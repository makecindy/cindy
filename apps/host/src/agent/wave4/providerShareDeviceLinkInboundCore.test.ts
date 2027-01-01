import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import type { RemoteAgentHost } from '../../../../desktop/src/main/remote-agent/host/runHost.js';
import type { HostBuiltinRemoteHosting } from '../remote-agent-builtin-hosting.js';
import {
  createHostProviderShareDeviceLinkInboundBridge,
  DELEGATION_DISPATCH_PORT_NAMES,
  type DeviceLinkShareInboundHostPorts,
  type DeviceLinkShareInboundOwnerController,
} from '../../assembly/provider-share-device-link-inbound.js';
import { HOST_DISPATCH_PORTS_WHILE_HELD } from '../../device-link.js';

function createFakeHostPorts(overrides: Partial<DeviceLinkShareInboundHostPorts> = {}) {
  const state = {
    current: true,
    held: false,
    accepting: true,
    normalAllowed: new Set<string>(['normal-peer']),
    offered: new Set<string>(['plugin-p']),
    toolsOnly: new Set<string>(),
    maker: { startHostedAgentSession: async () => ({ close: async () => {} }) as never },
    managedSkillsCalls: 0,
    builtinStarts: 0,
    builtinForks: 0,
    builtinPurges: 0,
  };
  const builtin: HostBuiltinRemoteHosting = {
    isAgentAvailable: () => true,
    startHosted: async () => {
      state.builtinStarts++;
      return { close: async () => {} } as never;
    },
    forkHosted: async () => {
      state.builtinForks++;
      return { sessionId: 'fork-1' } as never;
    },
    bindOwnerProviderRoute: () => ({ assertCurrent: () => {}, dispose: () => {} }) as never,
    ownerModelAllowed: () => true,
    readHostedSessionProvider: () => 'anthropic',
    purgeHostedTranscripts: async () => {
      state.builtinPurges++;
    },
    checkHostedReserve: async () => 'ok',
    providerAccess: {
      resolve: async () => 'anthropic',
      isAllowed: () => true,
      models: async () => ['opus'],
      restricted: () => false,
    },
    settleContextWindowBudget: () => 128000,
  };
  const host: DeviceLinkShareInboundHostPorts = {
    current: () => state.current,
    assertCurrent: () => {
      if (!state.current) throw new Error('[NOT_FOUND] Host account changed');
    },
    refuseWhileHeld: () => {
      if (state.held) throw new Error('[PRECONDITION_FAILED] Profile held');
    },
    businessWriteHold: () => state.held,
    assertAccepting: () => {
      if (!state.accepting) throw new Error('[PRECONDITION_FAILED] Maintenance active');
    },
    isNormalControllerAuthorized: peer => state.current && state.normalAllowed.has(peer),
    pluginEngines: {
      getMaker: () => state.maker,
      supportsHostToolsOnly: id => state.toolsOnly.has(id),
      isOffered: id => state.offered.has(id),
      managedSkills: async () => {
        state.managedSkillsCalls++;
        return [{ command: '/demo', dir: '/tmp/demo' }];
      },
    },
    builtin,
    ...overrides,
  };
  return { state, host, builtin };
}

function createFakeOwnerController() {
  const attached: Array<RemoteAgentHost | null> = [];
  let syncAccessCount = 0;
  let handleCalls = 0;
  let purgeCalls = 0;
  let budgetCalls = 0;
  const controller: DeviceLinkShareInboundOwnerController = {
    deviceLink: {
      providerShareAccess: {
        guestAccess: peer => (peer === 'share-guest' || peer === 'delegated-guest'
          ? { shareId: 's1', memberId: 'm1', providerId: 'p1', memberStatus: 'active' } as never
          : null),
        catalogGuestAccess: peer => (peer === 'share-guest' ? { shareId: 's1', memberId: 'm1', providerId: 'p1', memberStatus: 'active' } as never : null),
        denial: peer => (peer === 'share-guest' ? null : 'revoked'),
        ensureKnown: async () => {},
        hasShares: () => true,
        modelAllowed: () => true,
        hasExplicitModelSelection: () => false,
        revision: () => 7,
      },
      isControllerAuthorized: peer => peer === 'share-guest' || peer === 'normal-peer',
      dispatchDelegationPorts: {
        delegatedProviderShareGuestAccess: peer => (peer === 'delegated-guest' ? { shareId: 's1', memberId: 'm1', providerId: 'p1' } as never : null),
        locallyProvenProviderShareDelegation: peer => peer === 'delegated-guest',
        delegatedProviderShareLeases: () => [{ shareId: 's1', memberId: 'm1' } as never],
        invalidateProviderShareDelegation: () => {},
      },
      delegationPortHoldClasses: {
        delegatedProviderShareGuestAccess: 'read',
        locallyProvenProviderShareDelegation: 'read',
        delegatedProviderShareLeases: 'read',
        invalidateProviderShareDelegation: 'read',
      },
      remoteAgentHostDeps: {
        isAgentAvailable: () => true,
        startHosted: async () => ({ close: async () => {} }) as never,
        forkHosted: async () => ({ sessionId: 'f1' }) as never,
        bindOwnerProviderRoute: () => ({ assertCurrent: () => {}, dispose: () => {} }) as never,
        ownerModelAllowed: () => true,
        readHostedSessionProvider: () => 'anthropic',
        purgeHostedTranscripts: async () => {},
        settleContextWindowBudget: () => 64000,
        pluginEngines: {
          canUse: peer => peer === 'share-guest' || peer === 'normal-peer',
          supportsHostToolsOnly: () => true,
          isOffered: () => true,
          assertBudget: () => { budgetCalls++; },
          start: async () => ({ close: async () => {} }) as never,
        },
        managedSkills: async () => [{ command: '/s', dir: '/d' }],
        isControllerAuthorized: peer => peer === 'share-guest' || peer === 'normal-peer',
        controllerTrust: peer => (peer === 'share-guest' ? 'guest' : 'owner'),
        withPollAuthorizationSnapshot: read => read(),
        providerAccess: {
          resolve: async () => 'p1',
          isAllowed: () => true,
          models: async () => ['opus'],
          restricted: () => false,
        },
        bindGuestProviderRoute: async () => ({
          routeToken: 'rt-1',
          modelIds: ['opus'],
          allowsModel: async () => true,
          release: () => {},
        }),
        captureGuestExecution: () => ({ current: () => true, recordGuestUsage: () => {} }),
        reshare: { canUse: () => true, sync: async () => ({ entries: [] }), allows: () => true },
      },
      createRemoteAgentHandler: () => ({
        handle: async () => {
          handleCalls++;
          return { ok: true };
        },
        abortAll: () => {},
        abortControllers: async () => {},
        purgeControllers: async () => {
          purgeCalls++;
        },
        abortReshare: async () => {},
        revalidateModelAccess: async () => {},
        activeControllers: () => [],
        limitUsage: () => ({ total: 0, devices: 0, largestDevice: 0 }),
        turnRunningControllers: () => [],
      }),
    },
    attachRunHost: host => { attached.push(host); },
    syncAccess: async () => { syncAccessCount++; },
  };
  return {
    controller,
    attached,
    counts: () => ({ syncAccessCount, handleCalls, purgeCalls, budgetCalls }),
  };
}

test('bridge fails closed before bind, after dispose, and after close, and enforces single active host and runHost', async () => {
  const bridge = createHostProviderShareDeviceLinkInboundBridge({
    pluginRemoteUse: {
      isOfferedToGuests: () => true,
      isModelTurnedOff: () => false,
    },
  });

  assert.equal(bridge.state().bound, false);
  assert.equal(bridge.inboundDeps.current(), false);
  assert.equal(bridge.inboundDeps.businessWriteHold(), true);
  assert.equal(bridge.inboundDeps.isControllerAuthorized('normal-peer'), false);
  assert.equal(bridge.inboundDeps.pluginEngines.getMaker(), null);
  assert.equal(bridge.inboundDeps.pluginEngines.isOffered('plugin-p'), false);
  assert.equal(bridge.inboundDeps.builtin.isAgentAvailable('claude-code'), false);
  assert.throws(() => bridge.inboundDeps.assertCurrent(), /PRECONDITION_FAILED/);
  assert.throws(() => bridge.inboundDeps.refuseWhileHeld(), /PRECONDITION_FAILED/);
  assert.throws(() => bridge.inboundDeps.assertAccepting(), /PRECONDITION_FAILED/);
  await assert.rejects(() => bridge.inboundDeps.builtin.startHosted({} as never), /PRECONDITION_FAILED/);

  const owner = createFakeOwnerController();
  const seam = bridge.createSeam(owner.controller);
  const h1 = createFakeHostPorts();
  const binding1 = seam(h1.host);
  assert.ok(binding1);
  assert.equal(bridge.state().bound, true);
  assert.equal(bridge.state().runHostAttached, false);
  assert.equal(bridge.inboundDeps.current(), true);
  assert.equal(bridge.inboundDeps.businessWriteHold(), false);
  assert.equal(bridge.inboundDeps.isControllerAuthorized('normal-peer'), true);
  assert.equal(bridge.inboundDeps.builtin.isAgentAvailable('claude-code'), true);
  assert.deepEqual(await bridge.inboundDeps.pluginEngines.managedSkills(), [{ command: '/demo', dir: '/tmp/demo' }]);

  assert.throws(() => seam(createFakeHostPorts().host), /already has an active host binding/);

  const fakeRunHost1 = { id: 'run-host-1' } as unknown as RemoteAgentHost;
  const fakeRunHost2 = { id: 'run-host-2' } as unknown as RemoteAgentHost;
  binding1.attachRunHost(fakeRunHost1);
  assert.equal(bridge.state().runHostAttached, true);
  assert.deepEqual(owner.attached, [fakeRunHost1]);
  assert.throws(() => binding1.attachRunHost(fakeRunHost2), /already has an attached runHost/);

  const handler = binding1.createRemoteAgentHandler(fakeRunHost1);
  assert.deepEqual(await handler.handle('share-guest', { op: 'caps' }), { ok: true });
  await handler.purgeControllers!(() => true, true);
  binding1.remoteAgentHostDeps.pluginEngines!.assertBudget!('p1', 'share-guest');
  binding1.onAccessChanged();
  assert.equal(owner.counts().handleCalls, 1);
  assert.equal(owner.counts().purgeCalls, 1);
  assert.equal(owner.counts().budgetCalls, 1);
  assert.equal(owner.counts().syncAccessCount, 1);

  binding1.dispose();
  binding1.dispose();
  assert.equal(bridge.state().bound, false);
  assert.equal(bridge.state().runHostAttached, false);
  assert.deepEqual(owner.attached, [fakeRunHost1, null]);
  assert.equal(bridge.inboundDeps.current(), false);
  assert.equal(bridge.inboundDeps.businessWriteHold(), true);
  assert.equal(binding1.providerShareAccess.guestAccess('share-guest'), null);
  assert.equal(binding1.providerShareAccess.hasShares(), false);
  assert.equal(binding1.providerShareAccess.denial!('share-guest'), 'host-not-running');
  assert.equal(binding1.dispatchDelegationPorts.delegatedProviderShareGuestAccess('delegated-guest'), null);
  assert.equal(binding1.dispatchDelegationPorts.locallyProvenProviderShareDelegation('delegated-guest'), false);
  assert.deepEqual(binding1.dispatchDelegationPorts.delegatedProviderShareLeases(), []);
  assert.equal(binding1.remoteAgentHostDeps.isControllerAuthorized('share-guest'), false);
  assert.equal(binding1.remoteAgentHostDeps.pluginEngines!.canUse!('share-guest'), false);
  assert.equal(binding1.remoteAgentHostDeps.pluginEngines!.isOffered('p1', 'share-guest'), false);
  assert.throws(() => binding1.remoteAgentHostDeps.pluginEngines!.assertBudget!('p1', 'share-guest'), /PRECONDITION_FAILED/);
  await assert.rejects(() => handler.handle('share-guest', { op: 'caps' }), /PRECONDITION_FAILED/);
  await assert.rejects(() => handler.purgeControllers!(() => true, true), /PRECONDITION_FAILED/);
  binding1.onAccessChanged();
  assert.equal(owner.counts().syncAccessCount, 1);

  const h2 = createFakeHostPorts({ builtin: undefined, pluginEngines: { getMaker: () => null, supportsHostToolsOnly: () => false, isOffered: () => false } });
  const binding2 = seam(h2.host);
  assert.ok(binding2);
  assert.equal(binding2.remoteAgentHostDeps.isAgentAvailable('claude-code'), false);
  assert.equal(binding2.remoteAgentHostDeps.forkHosted, undefined);
  assert.equal(binding2.remoteAgentHostDeps.bindOwnerProviderRoute, undefined);
  assert.equal(binding2.remoteAgentHostDeps.purgeHostedTranscripts, undefined);
  assert.equal(binding2.remoteAgentHostDeps.settleContextWindowBudget, undefined);
  assert.equal(binding2.remoteAgentHostDeps.managedSkills, undefined);
  binding2.attachRunHost(fakeRunHost2);
  assert.deepEqual(owner.attached, [fakeRunHost1, null, fakeRunHost2]);

  bridge.close();
  assert.equal(bridge.state().closed, true);
  assert.equal(bridge.state().bound, false);
  assert.deepEqual(owner.attached, [fakeRunHost1, null, fakeRunHost2, null]);
  assert.equal(seam(createFakeHostPorts().host), null);
});

test('bridge validates options and delegation hold classes and is loaded only by its assembly and the cutover', () => {
  assert.throws(() => createHostProviderShareDeviceLinkInboundBridge({} as never), /requires valid pluginRemoteUse ports/);
  const bridge = createHostProviderShareDeviceLinkInboundBridge({
    pluginRemoteUse: { isOfferedToGuests: () => true, isModelTurnedOff: () => false },
  });
  const badOwner = createFakeOwnerController();
  assert.throws(() => bridge.createSeam({
    ...badOwner.controller,
    deviceLink: {
      ...badOwner.controller.deviceLink,
      delegationPortHoldClasses: {
        ...badOwner.controller.deviceLink.delegationPortHoldClasses,
        delegatedProviderShareLeases: 'unbound' as never,
      },
    },
  }), /Invalid share delegation hold class/);

  const root = path.join(import.meta.dirname, '..', '..');
  const readers = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support')
    && /provider-share-device-link-inbound|providerShareDeviceLinkInboundCore|createHostProviderShareDeviceLinkInboundBridge|createProviderShareDeviceLinkInboundCore/.test(
      fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(
    readers.sort(),
    [
      'agent/wave4/providerShareDeviceLinkInboundCore.ts',
      'assembly/provider-share-cutover.ts',
      'assembly/provider-share-device-link-inbound.ts',
    ].map(f => path.normalize(f)),
  );
  for (const file of readers) {
    assert.doesNotMatch(
      fs.readFileSync(path.join(root, file), 'utf8'),
      /setInterval|registerHost|hostIpcEntries|hostIpcDomains|setProviderShareAccess|installProviderShareUsageStore|setProviderShareReshareEvents/,
    );
  }
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), true);
  for (const key of DELEGATION_DISPATCH_PORT_NAMES) {
    assert.equal(HOST_DISPATCH_PORTS_WHILE_HELD[key], 'unbound');
  }
});

test('bridge preserves delegated catalogGuestAccess null isolation, null denial, attachRunHost rollback, and fences all remoteAgentHostDeps across rebind', async () => {
  const bridge = createHostProviderShareDeviceLinkInboundBridge({
    pluginRemoteUse: {
      isOfferedToGuests: () => true,
      isModelTurnedOff: () => false,
    },
  });
  let staleCalls = 0;
  const owner = createFakeOwnerController();
  const baseDeps = owner.controller.deviceLink.remoteAgentHostDeps;
  let throwAttach = false;
  const instrumentedOwner: DeviceLinkShareInboundOwnerController = {
    ...owner.controller,
    attachRunHost(host) {
      if (throwAttach && host !== null) throw new Error('attach-boom');
      owner.controller.attachRunHost(host);
    },
    deviceLink: {
      ...owner.controller.deviceLink,
      remoteAgentHostDeps: {
        ...baseDeps,
        bindOwnerProviderRoute: (...args) => { staleCalls++; return baseDeps.bindOwnerProviderRoute!(...args); },
        ownerModelAllowed: (...args) => { staleCalls++; return baseDeps.ownerModelAllowed!(...args); },
        readHostedSessionProvider: (...args) => { staleCalls++; return baseDeps.readHostedSessionProvider!(...args); },
        purgeHostedTranscripts: async (...args) => { staleCalls++; return baseDeps.purgeHostedTranscripts!(...args); },
        settleContextWindowBudget: (...args) => { staleCalls++; return baseDeps.settleContextWindowBudget!(...args); },
        pluginEngines: {
          ...baseDeps.pluginEngines!,
          supportsHostToolsOnly: id => { staleCalls++; return baseDeps.pluginEngines!.supportsHostToolsOnly!(id); },
        },
        managedSkills: async () => { staleCalls++; return baseDeps.managedSkills!(); },
        providerAccess: {
          resolve: async (...args) => { staleCalls++; return baseDeps.providerAccess!.resolve(...args); },
          isAllowed: (...args) => { staleCalls++; return baseDeps.providerAccess!.isAllowed(...args); },
          models: async (...args) => { staleCalls++; return baseDeps.providerAccess!.models!(...args); },
          restricted: (...args) => { staleCalls++; return baseDeps.providerAccess!.restricted!(...args); },
        },
        bindGuestProviderRoute: async (...args) => { staleCalls++; return baseDeps.bindGuestProviderRoute!(...args); },
        captureGuestExecution: (...args) => {
          staleCalls++;
          const inner = baseDeps.captureGuestExecution!(...args);
          return {
            current: () => { staleCalls++; return inner.current(); },
            recordGuestUsage: (...u) => { staleCalls++; inner.recordGuestUsage(...u); },
          };
        },
        reshare: {
          canUse: (...args) => { staleCalls++; return baseDeps.reshare!.canUse!(...args); },
          sync: async (...args) => { staleCalls++; return baseDeps.reshare!.sync(...args); },
          allows: (...args) => { staleCalls++; return baseDeps.reshare!.allows(...args); },
        },
      },
    },
  };

  const seam = bridge.createSeam(instrumentedOwner);
  const binding1 = seam(createFakeHostPorts().host);
  assert.ok(binding1);

  assert.notEqual(binding1.providerShareAccess.guestAccess('delegated-guest'), null);
  assert.equal(binding1.providerShareAccess.catalogGuestAccess!('delegated-guest'), null);
  assert.notEqual(binding1.providerShareAccess.catalogGuestAccess!('share-guest'), null);
  assert.equal(binding1.providerShareAccess.denial!('share-guest'), null);
  assert.equal(binding1.providerShareAccess.denial!('other-guest'), 'revoked');

  throwAttach = true;
  assert.throws(() => binding1.attachRunHost({ id: 'boom-host' } as unknown as RemoteAgentHost), /attach-boom/);
  assert.equal(bridge.state().runHostAttached, false);
  throwAttach = false;

  const capturedWhileActive = binding1.remoteAgentHostDeps.captureGuestExecution!('share-guest');
  assert.equal(capturedWhileActive.current(), true);
  const boundRouteWhileActive = await binding1.remoteAgentHostDeps.bindGuestProviderRoute!({
    controller: 'share-guest',
    kind: 'claude-code',
    providerId: 'p1',
    sessionId: 's1',
    hostSessionId: 'hs1',
    isCurrent: () => true,
  });
  assert.ok(boundRouteWhileActive);
  assert.equal(await boundRouteWhileActive.allowsModel!('opus'), true);

  binding1.dispose();
  const binding2 = seam(createFakeHostPorts().host);
  assert.ok(binding2);
  const beforeStale = staleCalls;

  assert.throws(() => binding1.remoteAgentHostDeps.bindOwnerProviderRoute!('hs', 'p1'), /PRECONDITION_FAILED/);
  assert.equal(binding1.remoteAgentHostDeps.ownerModelAllowed!('hs', 'p1', 'claude-code', 'opus'), false);
  assert.equal(binding1.remoteAgentHostDeps.readHostedSessionProvider!('hs'), null);
  await assert.rejects(() => binding1.remoteAgentHostDeps.purgeHostedTranscripts!(['hs'], ['n']), /PRECONDITION_FAILED/);
  assert.throws(() => binding1.remoteAgentHostDeps.settleContextWindowBudget!('claude-code', 'p1', 'opus', 64000), /PRECONDITION_FAILED/);
  assert.equal(binding1.remoteAgentHostDeps.pluginEngines!.supportsHostToolsOnly!('p1'), false);
  assert.deepEqual(await binding1.remoteAgentHostDeps.managedSkills!(), []);
  assert.equal(await binding1.remoteAgentHostDeps.providerAccess!.resolve('claude-code', 'opus', 'p1', 'share-guest'), null);
  assert.equal(binding1.remoteAgentHostDeps.providerAccess!.isAllowed('p1', 'share-guest', 'opus'), false);
  assert.deepEqual(await binding1.remoteAgentHostDeps.providerAccess!.models!('claude-code', 'p1', 'share-guest'), []);
  assert.equal(binding1.remoteAgentHostDeps.providerAccess!.restricted!('p1', 'share-guest'), true);
  assert.equal(await binding1.remoteAgentHostDeps.bindGuestProviderRoute!({
    controller: 'share-guest',
    kind: 'claude-code',
    providerId: 'p1',
    sessionId: 's2',
    hostSessionId: 'hs2',
    isCurrent: () => true,
  }), null);
  assert.equal(await boundRouteWhileActive.allowsModel!('opus'), false);
  assert.throws(() => binding1.remoteAgentHostDeps.captureGuestExecution!('share-guest'), /PRECONDITION_FAILED/);
  assert.equal(capturedWhileActive.current(), false);
  assert.throws(() => capturedWhileActive.recordGuestUsage('share-guest', {} as never), /PRECONDITION_FAILED/);
  assert.equal(binding1.remoteAgentHostDeps.reshare!.canUse!('share-guest'), false);
  assert.equal(binding1.remoteAgentHostDeps.reshare!.allows('share-guest', 'k'), false);
  await assert.rejects(() => binding1.remoteAgentHostDeps.reshare!.sync('share-guest', [], { id: 'b', count: 1, index: 0 }), /PRECONDITION_FAILED/);
  assert.equal(staleCalls, beforeStale, 'stale binding1 ports must never cross generation boundary into binding2');

  binding2.dispose();
  bridge.close();
});

test('bridge keeps failing detach retryable and fail-closed without blocking close or allowing second host', () => {
  const bridge = createHostProviderShareDeviceLinkInboundBridge({
    pluginRemoteUse: {
      isOfferedToGuests: () => true,
      isModelTurnedOff: () => false,
    },
  });
  const owner = createFakeOwnerController();
  let failDetachCount = 0;
  let detachAttempts = 0;
  const flakyOwner: DeviceLinkShareInboundOwnerController = {
    ...owner.controller,
    attachRunHost(host) {
      if (host === null) {
        detachAttempts++;
        if (failDetachCount > 0) {
          failDetachCount--;
          throw new Error('detach-boom');
        }
      }
      owner.controller.attachRunHost(host);
    },
  };

  const seam = bridge.createSeam(flakyOwner);
  const binding1 = seam(createFakeHostPorts().host);
  assert.ok(binding1);
  const runHost1 = { id: 'rh-1' } as unknown as RemoteAgentHost;
  binding1.attachRunHost(runHost1);
  assert.equal(bridge.state().runHostAttached, true);

  failDetachCount = 2;
  assert.throws(() => binding1.dispose(), /detach-boom/);
  assert.equal(detachAttempts, 1);
  assert.equal(bridge.state().bound, false);
  assert.equal(bridge.state().runHostAttached, true);
  assert.equal(bridge.inboundDeps.current(), false);
  assert.equal(bridge.inboundDeps.businessWriteHold(), true);
  assert.equal(binding1.providerShareAccess.guestAccess('share-guest'), null);
  assert.equal(binding1.remoteAgentHostDeps.isControllerAuthorized('share-guest'), false);

  assert.throws(() => seam(createFakeHostPorts().host), /detach-boom/);
  assert.equal(detachAttempts, 2);
  assert.equal(bridge.state().bound, false);
  assert.equal(bridge.state().runHostAttached, true);

  binding1.dispose();
  assert.equal(detachAttempts, 3);
  assert.equal(bridge.state().bound, false);
  assert.equal(bridge.state().runHostAttached, false);
  assert.equal(binding1.providerShareAccess.guestAccess('share-guest'), null);
  assert.equal(bridge.inboundDeps.current(), false);

  binding1.dispose();
  binding1.attachRunHost(null);
  assert.equal(detachAttempts, 3);

  const binding2 = seam(createFakeHostPorts().host);
  assert.ok(binding2);
  const runHost2 = { id: 'rh-2' } as unknown as RemoteAgentHost;
  binding2.attachRunHost(runHost2);
  failDetachCount = 2;
  assert.throws(() => binding2.attachRunHost(null), /detach-boom/);
  assert.equal(detachAttempts, 4);
  assert.equal(bridge.state().bound, false);
  assert.equal(bridge.state().runHostAttached, true);
  assert.equal(binding2.providerShareAccess.guestAccess('share-guest'), null);

  assert.throws(() => bridge.close(), /detach-boom/);
  assert.equal(detachAttempts, 5);
  assert.equal(bridge.state().closed, true);
  assert.equal(bridge.state().bound, false);
  assert.equal(bridge.state().runHostAttached, true);
  assert.equal(seam(createFakeHostPorts().host), null);

  bridge.close();
  assert.equal(detachAttempts, 6);
  assert.equal(bridge.state().runHostAttached, false);
  bridge.close();
  assert.equal(detachAttempts, 6);
});

test('bridge closes late handles once and rejects stale results across all in-flight async ports after dispose or rebind', async () => {
  const bridge = createHostProviderShareDeviceLinkInboundBridge({
    pluginRemoteUse: {
      isOfferedToGuests: () => true,
      isModelTurnedOff: () => false,
    },
  });

  const makeDeferred = <T>() => Promise.withResolvers<T>();
  const h1Start = makeDeferred<{ close: () => Promise<void> }>();
  const h1Fork = makeDeferred<{ sessionId: string }>();
  const h1Purge = makeDeferred<void>();
  const h1Resolve = makeDeferred<string | null>();
  const h1Models = makeDeferred<string[]>();
  const h1Skills = makeDeferred<Array<{ command: string; dir: string }>>();
  const h1PluginStart = makeDeferred<{ close: () => Promise<void> }>();
  const h1Insights = makeDeferred<unknown>();
  const h1AgentNet = makeDeferred<unknown>();
  const h1Reshare = makeDeferred<{ entries: never[] }>();
  const h1Handle = makeDeferred<unknown>();
  const h1PurgeCtrl = makeDeferred<void>();

  const host1 = createFakeHostPorts();
  host1.host.builtin!.startHosted = () => h1Start.promise as never;
  host1.host.builtin!.forkHosted = () => h1Fork.promise as never;
  host1.host.builtin!.purgeHostedTranscripts = () => h1Purge.promise;
  host1.host.builtin!.providerAccess.resolve = () => h1Resolve.promise;
  host1.host.builtin!.providerAccess.models = () => h1Models.promise;
  host1.host.pluginEngines.managedSkills = () => h1Skills.promise;

  const owner = createFakeOwnerController();
  const ownerWithBridge: DeviceLinkShareInboundOwnerController = {
    ...owner.controller,
    deviceLink: {
      ...owner.controller.deviceLink,
      providerShareAccess: {
        ...owner.controller.deviceLink.providerShareAccess,
        insights: () => h1Insights.promise,
        agentNetLink: () => h1AgentNet.promise,
      },
      remoteAgentHostDeps: {
        ...owner.controller.deviceLink.remoteAgentHostDeps,
        startHosted: input => bridge.inboundDeps.builtin.startHosted(input),
        forkHosted: (kind, opts) => bridge.inboundDeps.builtin.forkHosted!(kind, opts),
        purgeHostedTranscripts: (a, b) => bridge.inboundDeps.builtin.purgeHostedTranscripts!(a, b),
        managedSkills: () => bridge.inboundDeps.pluginEngines.managedSkills(),
        pluginEngines: {
          ...owner.controller.deviceLink.remoteAgentHostDeps.pluginEngines!,
          start: () => h1PluginStart.promise as never,
        },
        reshare: {
          ...owner.controller.deviceLink.remoteAgentHostDeps.reshare!,
          sync: () => h1Reshare.promise,
        },
      },
      createRemoteAgentHandler: () => ({
        handle: () => h1Handle.promise,
        abortAll: () => {},
        abortControllers: async () => {},
        purgeControllers: () => h1PurgeCtrl.promise,
        abortReshare: async () => {},
        revalidateModelAccess: async () => {},
        activeControllers: () => [],
        limitUsage: () => ({ total: 0, devices: 0, largestDevice: 0 }),
        turnRunningControllers: () => [],
      }),
    },
  };

  const seam = bridge.createSeam(ownerWithBridge);
  const binding1 = seam(host1.host);
  assert.ok(binding1);
  const handler = binding1.createRemoteAgentHandler({ id: 'rh-async' } as unknown as RemoteAgentHost);

  const pStart = binding1.remoteAgentHostDeps.startHosted({} as never);
  const pFork = binding1.remoteAgentHostDeps.forkHosted!('claude-code', {} as never);
  const pPurge = binding1.remoteAgentHostDeps.purgeHostedTranscripts!(['hs'], ['n']);
  const pPluginStart = binding1.remoteAgentHostDeps.pluginEngines!.start({} as never);
  const pResolve = bridge.inboundDeps.builtin.providerAccess.resolve('claude-code', 'opus', 'p1', 'share-guest');
  const pModels = bridge.inboundDeps.builtin.providerAccess.models!('claude-code', 'p1', 'share-guest');
  const pInboundSkills = bridge.inboundDeps.pluginEngines.managedSkills();
  const pBindingSkills = binding1.remoteAgentHostDeps.managedSkills!();
  const pInsights = binding1.providerShareAccess.insights!('share-guest', {});
  const pAgentNet = binding1.providerShareAccess.agentNetLink!('share-guest', {});
  const pReshare = binding1.remoteAgentHostDeps.reshare!.sync('share-guest', [], { id: 'b', count: 1, index: 0 });
  const pHandle = handler.handle('share-guest', { op: 'caps' });
  const pPurgeCtrl = handler.purgeControllers!(() => true, true);

  binding1.dispose();
  const binding2 = seam(createFakeHostPorts().host);
  assert.ok(binding2);

  let startCloses = 0;
  let pluginCloses = 0;
  h1Start.resolve({
    close: async () => {
      startCloses++;
    },
  });
  h1PluginStart.resolve({
    close: async () => {
      pluginCloses++;
      throw new Error('close-boom');
    },
  });
  h1Fork.resolve({ sessionId: 'stale-fork' });
  h1Purge.resolve();
  h1Resolve.resolve('stale-provider');
  h1Models.resolve(['stale-model']);
  h1Skills.resolve([{ command: '/stale', dir: '/stale' }]);
  h1Insights.resolve({ stale: true });
  h1AgentNet.resolve({ stale: true });
  h1Reshare.resolve({ entries: [] });
  h1Handle.resolve({ ok: true });
  h1PurgeCtrl.resolve();

  await assert.rejects(() => pStart, /PRECONDITION_FAILED/);
  await assert.rejects(() => pPluginStart, /PRECONDITION_FAILED/);
  await assert.rejects(() => pFork, /PRECONDITION_FAILED/);
  await assert.rejects(() => pPurge, /PRECONDITION_FAILED/);
  await assert.rejects(() => pInsights, /PRECONDITION_FAILED/);
  await assert.rejects(() => pAgentNet, /PRECONDITION_FAILED/);
  await assert.rejects(() => pReshare, /PRECONDITION_FAILED/);
  await assert.rejects(() => pHandle, /PRECONDITION_FAILED/);
  await assert.rejects(() => pPurgeCtrl, /PRECONDITION_FAILED/);
  assert.equal(await pResolve, null);
  assert.deepEqual(await pModels, []);
  assert.deepEqual(await pInboundSkills, []);
  assert.deepEqual(await pBindingSkills, []);
  assert.equal(startCloses, 1, 'late builtin handle must be closed exactly once even across inboundDeps + binding layers');
  assert.equal(pluginCloses, 1, 'late plugin handle must be closed once and not leaked when close() throws');

  binding2.dispose();
  bridge.close();
});
