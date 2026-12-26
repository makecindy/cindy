import assert from 'node:assert/strict';
import test from 'node:test';
import { providerShareGuestPeer, type ProviderShareOwned } from '@cindy/device-link';
import type { ProviderShareAccessPort } from '../../../../desktop/src/main/device-link/dispatch.js';
import type { ProviderShareMemberTokenLimit } from '../../../../desktop/src/shared/providerShareBudget.js';
import {
  createProviderShareOwnerInboundCore,
  type OwnerInboundShareSession,
} from './providerShareOwnerInboundCore.js';
import {
  createOwnerInboundJointSession,
  type OwnerInboundJointActiveSession,
  type OwnerInboundJointDelegationPort,
  type OwnerInboundJointGuests,
  type OwnerInboundJointSource,
} from './providerShareOwnerInboundJointCore.js';
import { createHostShareJointInboundSession } from '../../assembly/provider-share-owner-inbound-joint.js';
import type { wireHostShares } from '../../assembly/provider-share-command.js';

const verifyWiredShareServiceFitsJoint: (service: ReturnType<typeof wireHostShares>) => OwnerInboundJointSource = service => service;
void verifyWiredShareServiceFitsJoint;

const SHARE_ID = 'share-joint-1';
const MEMBER_A = 'member-a';
const PROVIDER = 'plugin-provider-a';

function makeHarness() {
  const state = {
    attached: true,
    writable: true,
    reconciled: true,
    phase: 'ready',
    runtimeKey: 'rk-1' as string | null,
    ownerScope: 'owner-scope-1',
    ownerDeviceId: 'owner-dev-1' as string | null,
    policyRevision: 1,
    ownerAlive: true,
    authorityAlive: true,
    activeCheckAlive: true,
    loaded: [{
      shareId: SHARE_ID,
      providerId: PROVIDER,
      providerLabel: 'Plugin A',
      hostDeviceId: 'owner-dev-1',
      createdAt: '2026-12-25T00:00:00.000Z',
      requests: [],
      members: [{
        memberId: MEMBER_A,
        displayName: 'Alice',
        avatarUrl: null,
        region: 'global',
        status: 'active',
        joinedAt: '2026-12-25T00:00:00.000Z',
      }],
    }] as readonly ProviderShareOwned[] | null,
    tokenLimit: null as ProviderShareMemberTokenLimit | null,
    usageAvailable: true,
    usageThrows: false,
    usedTokens: 0,
    hasAccess: true,
    hasGuests: true,
    hasAdmissionView: false,
    admissionViewLoaded: null as readonly ProviderShareOwned[] | null,
    delegation: null as OwnerInboundJointDelegationPort | null,
  };

  const access: ProviderShareAccessPort = {
    guestAccess: () => ({ shareId: SHARE_ID, memberId: MEMBER_A, providerId: PROVIDER }),
    ensureKnown: async () => {},
    hasShares: () => true,
  };

  const pruneReshares: OwnerInboundJointGuests['lifecycle']['effects']['pruneReshares'] = async (_match, check) => {
    check();
  };

  const guest: OwnerInboundJointGuests['guest'] = {
    providerAccess: {
      resolve: async () => PROVIDER,
      isAllowed: () => true,
      models: async () => ['m1'],
      restricted: () => false,
    },
    bindGuestProviderRoute: async () => null,
    captureGuestExecution: () => ({
      current: () => true,
      recordGuestUsage: () => {},
    }),
    reshare: {
      canUse: () => true,
      sync: async () => ({ entries: [] }),
      allows: () => true,
    },
  };

  const guests: OwnerInboundJointGuests = {
    lifecycle: { effects: { pruneReshares } },
    admission: {
      get view() {
        return state.hasAdmissionView ? { loaded: () => state.admissionViewLoaded } : undefined;
      },
      get access() {
        return state.hasAccess ? access : undefined;
      },
      state: () => ({ phase: state.phase }),
    },
    guest,
  };

  const makeActive = (tag: string): OwnerInboundJointActiveSession => ({
    command: {
      lifecycle: {
        runtimeKey: () => state.runtimeKey,
        loaded: () => state.loaded,
      },
      owner: {
        capture: () => () => {
          if (!state.ownerAlive) throw new Error(`owner rotated (${tag})`);
        },
      },
    },
    writable: () => state.writable,
    reconciled: () => state.reconciled,
    check: () => {
      if (!state.activeCheckAlive) throw new Error(`active check failed (${tag})`);
    },
  });

  let active: OwnerInboundJointActiveSession | null = makeActive('s1');

  const joint: OwnerInboundJointSource = {
    isAttached: () => state.attached,
    current: () => active,
    authority: {
      capture: () => ({
        check: () => {
          if (!state.authorityAlive) throw new Error('authority expired');
        },
      }),
    },
    usage: {
      reader: () => {
        if (state.usageThrows) throw new Error('usage ledger unreadable');
        return {
          memberTokenSnapshot: () => ({
            available: state.usageAvailable,
            windowStart: '2026-11-26',
            windowEnd: '2026-12-25',
            nextWindowAt: Date.now() + 86_400_000,
            models: state.usedTokens > 0 ? [{ model: 'm1', tokens: state.usedTokens }] : [],
          }),
        };
      },
    },
    get guests() {
      return state.hasGuests ? guests : undefined;
    },
  };

  const models = {
    read: () => ({
      models: ['m1'],
      providerModels: null,
      memberBudget: null,
      memberTokenLimit: state.tokenLimit,
      ownerTokenLimit: null,
    }),
    allows: (_providerId: string, model: string) => model === 'm1',
  };

  const adapter = createOwnerInboundJointSession({
    joint,
    ownerScope: () => state.ownerScope,
    ownerDeviceId: () => state.ownerDeviceId,
    models,
    policyRevision: () => state.policyRevision,
    modelAvailable: (_providerId, model) => model === 'm1',
    delegation: () => state.delegation,
  });

  const fitsOwnerInbound: () => OwnerInboundShareSession | null = adapter.live;

  return {
    state,
    access,
    guest,
    pruneReshares,
    models,
    adapter,
    fitsOwnerInbound,
    makeActive,
    setActive(next: OwnerInboundJointActiveSession | null) {
      active = next;
    },
  };
}

test('joint session adapter reuses exact same session instances, handles rotation, hold, and missing access fail-closed', () => {
  const h = makeHarness();
  const s1 = h.fitsOwnerInbound();
  assert.ok(s1);
  assert.equal(h.adapter.live(), s1);
  assert.equal(s1.access, h.access);
  assert.equal(s1.guest, h.guest);
  assert.equal(s1.pruneReshares, h.pruneReshares);
  assert.equal(s1.models, h.models);
  assert.equal(s1.ownerScope, 'owner-scope-1');
  assert.equal(s1.ownerDeviceId, 'owner-dev-1');
  assert.equal(s1.runtimeKey(), 'rk-1');
  assert.equal(s1.policyRevision(), 1);
  assert.equal(s1.delegation, null);

  const writable1 = s1.captureWritable();
  assert.doesNotThrow(() => writable1());
  h.state.activeCheckAlive = false;
  assert.throws(() => writable1(), /active check failed/);
  h.state.activeCheckAlive = true;
  h.state.authorityAlive = false;
  assert.throws(() => writable1(), /authority expired/);
  h.state.authorityAlive = true;

  h.state.writable = false;
  assert.equal(h.adapter.live(), s1);
  assert.equal(s1.runtimeKey(), null);
  h.state.writable = true;
  assert.equal(s1.runtimeKey(), 'rk-1');

  h.state.reconciled = false;
  assert.equal(s1.runtimeKey(), null);
  h.state.reconciled = true;
  h.state.phase = 'recovering';
  assert.equal(s1.runtimeKey(), null);
  h.state.phase = 'ready';
  assert.equal(s1.runtimeKey(), 'rk-1');

  h.state.attached = false;
  assert.equal(h.adapter.live(), null);
  assert.throws(() => writable1(), /Shared provider joint session expired/);
  h.state.attached = true;

  h.setActive(h.makeActive('s2'));
  const s2 = h.adapter.live();
  assert.ok(s2);
  assert.notEqual(s2, s1);
  assert.throws(() => writable1(), /Shared provider joint session expired/);

  h.state.hasAccess = false;
  assert.equal(h.adapter.live(), null);
  h.state.hasAccess = true;
  h.state.hasGuests = false;
  assert.equal(h.adapter.live(), null);
});

test('assertPluginEngineBudget reuses createShareExecutionBudget and matches Desktop assertMemberTokenLimit when usage is exhausted or unreadable', () => {
  const h = makeHarness();
  const s = h.adapter.live();
  assert.ok(s);

  h.state.tokenLimit = null;
  h.state.usageAvailable = false;
  assert.doesNotThrow(() => s.assertPluginEngineBudget(PROVIDER, MEMBER_A));
  h.state.usageThrows = true;
  assert.doesNotThrow(() => s.assertPluginEngineBudget(PROVIDER, MEMBER_A));
  h.state.usageThrows = false;
  h.state.usageAvailable = true;

  h.state.tokenLimit = { basis: 'member-input-output-30d', enabled: false, maxTokens: 100 };
  h.state.usedTokens = 500;
  assert.doesNotThrow(() => s.assertPluginEngineBudget(PROVIDER, MEMBER_A));

  h.state.tokenLimit = { basis: 'member-input-output-30d', enabled: true, maxTokens: 100 };
  h.state.usedTokens = 40;
  assert.doesNotThrow(() => s.assertPluginEngineBudget(PROVIDER, MEMBER_A));

  h.state.usedTokens = 100;
  assert.throws(
    () => s.assertPluginEngineBudget(PROVIDER, MEMBER_A),
    error => (error as { code?: string }).code === 'REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED'
      && /REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED/.test(String(error)),
  );

  h.state.usedTokens = 10;
  h.state.usageAvailable = false;
  assert.throws(
    () => s.assertPluginEngineBudget(PROVIDER, MEMBER_A),
    error => (error as { code?: string }).code === 'REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED',
  );
  h.state.usageAvailable = true;

  h.state.usageThrows = true;
  assert.throws(
    () => s.assertPluginEngineBudget(PROVIDER, MEMBER_A),
    error => (error as { code?: string }).code === 'REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED',
  );
  h.state.usageThrows = false;

  h.state.loaded = null;
  assert.throws(
    () => s.assertPluginEngineBudget(PROVIDER, MEMBER_A),
    error => (error as { code?: string }).code === 'REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED',
  );
});

test('admission view closed null never falls back to ungated lifecycle roster and stale session delegation returns null', () => {
  const h = makeHarness();
  const port: OwnerInboundJointDelegationPort = {
    signal: new AbortController().signal,
    guestAccess: () => null,
    taskAccess: () => null,
    fence: () => 'none',
    leases: () => [],
    invalidate() {},
    proof: () => null,
  };
  h.state.delegation = port;
  h.state.tokenLimit = { basis: 'member-input-output-30d', enabled: true, maxTokens: 100 };
  h.state.usedTokens = 10;
  h.state.hasAdmissionView = true;
  h.state.admissionViewLoaded = null;

  const s1 = h.adapter.live();
  assert.ok(s1);
  assert.equal(s1.delegation, port);

  assert.throws(
    () => s1.assertPluginEngineBudget(PROVIDER, MEMBER_A),
    error => (error as { code?: string }).code === 'REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED',
  );

  h.state.admissionViewLoaded = h.state.loaded;
  assert.doesNotThrow(() => s1.assertPluginEngineBudget(PROVIDER, MEMBER_A));

  h.setActive(h.makeActive('s2'));
  assert.equal(s1.delegation, null);
});

test('member rotation, reconnect abort, budget release, and stale controllers fail closed across joint session and OwnerInboundCore', async () => {
  const MEMBER_B = 'member-b';
  const peerA = providerShareGuestPeer(SHARE_ID, MEMBER_A, 'guest-dev-a');
  const peerB = providerShareGuestPeer(SHARE_ID, MEMBER_B, 'guest-dev-b');
  const h = makeHarness();

  const makeRow = (memberIds: string[]): readonly ProviderShareOwned[] => [{
    shareId: SHARE_ID,
    providerId: PROVIDER,
    providerLabel: 'Plugin A',
    hostDeviceId: 'owner-dev-1',
    createdAt: '2026-12-25T00:00:00.000Z',
    requests: [],
    members: memberIds.map(memberId => ({
      memberId,
      displayName: memberId,
      avatarUrl: null,
      region: 'global',
      status: 'active',
      joinedAt: '2026-12-25T00:00:00.000Z',
    })),
  }];

  h.state.loaded = makeRow([MEMBER_A, MEMBER_B]);
  h.state.tokenLimit = { basis: 'member-input-output-30d', enabled: true, maxTokens: 100 };
  h.state.usedTokens = 40;
  h.access.guestAccess = (peer: string) => {
    const activeMembers = h.state.loaded?.[0]?.members.map(m => m.memberId) ?? [];
    if (peer === peerA && activeMembers.includes(MEMBER_A)) {
      return { shareId: SHARE_ID, memberId: MEMBER_A, providerId: PROVIDER };
    }
    if (peer === peerB && activeMembers.includes(MEMBER_B)) {
      return { shareId: SHARE_ID, memberId: MEMBER_B, providerId: PROVIDER };
    }
    return null;
  };

  const inbound = createProviderShareOwnerInboundCore(h.fitsOwnerInbound, {
    current: () => true,
    assertCurrent() {},
    refuseWhileHeld() {},
    isControllerAuthorized: () => true,
    pluginEngines: {
      supportsHostToolsOnly: () => true,
      isOffered: () => true,
      start: async () => ({ stop: async () => {} } as never),
    },
    pluginRemoteUse: {
      isOfferedToGuests: () => true,
      isModelTurnedOff: () => false,
    },
  });

  const pluginEngines = inbound.remoteAgentHostDeps.pluginEngines!;
  const canUse = pluginEngines.canUse!;
  const assertBudget = pluginEngines.assertBudget!;
  const s1 = h.adapter.live();
  assert.ok(s1);
  assert.equal(canUse(peerA), true);
  assert.equal(canUse(peerB), true);
  assert.doesNotThrow(() => assertBudget(PROVIDER, peerA));
  assert.doesNotThrow(() => assertBudget(PROVIDER, peerB));

  h.state.reconciled = false;
  assert.equal(s1.runtimeKey(), null);
  assert.equal(canUse(peerA), false);
  assert.throws(() => s1.assertPluginEngineBudget(PROVIDER, MEMBER_A), /Shared provider joint session expired/);
  h.state.tokenLimit = null;
  assert.throws(() => s1.assertPluginEngineBudget(PROVIDER, MEMBER_A), /Shared provider joint session expired/);
  h.state.tokenLimit = { basis: 'member-input-output-30d', enabled: true, maxTokens: 100 };

  h.state.reconciled = true;
  h.state.phase = 'recovering';
  assert.equal(s1.runtimeKey(), null);
  assert.throws(() => s1.assertPluginEngineBudget(PROVIDER, MEMBER_A), /Shared provider joint session expired/);

  h.state.phase = 'ready';
  h.state.writable = false;
  assert.equal(s1.runtimeKey(), null);
  assert.throws(() => s1.assertPluginEngineBudget(PROVIDER, MEMBER_A), /Shared provider joint session expired/);

  h.state.writable = true;
  h.state.runtimeKey = 'rk-2';
  h.state.loaded = makeRow([MEMBER_B]);
  assert.equal(s1.runtimeKey(), 'rk-2');

  const aborted: string[] = [];
  const revalidated: number[] = [];
  const changed = await inbound.noteGenerationChange({
    revalidateModelAccess: async () => { revalidated.push(1); },
    abortControllers: async match => {
      for (const peer of [peerA, peerB, 'normal-device']) {
        if (match(peer)) aborted.push(peer);
      }
    },
    abortReshare: async () => {},
  });
  assert.equal(changed, true);
  assert.equal(revalidated.length, 1);
  assert.equal(aborted.includes('normal-device'), false);
  assert.equal(aborted.includes(peerA), true);

  assert.equal(canUse(peerA), false);
  assert.throws(() => assertBudget(PROVIDER, peerA), /REMOTE_AGENT_PROVIDER_NOT_ALLOWED/);
  assert.throws(
    () => s1.assertPluginEngineBudget(PROVIDER, MEMBER_A),
    error => (error as { code?: string }).code === 'REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED',
  );
  assert.equal(canUse(peerB), true);
  assert.doesNotThrow(() => assertBudget(PROVIDER, peerB));

  h.state.usedTokens = 100;
  assert.throws(
    () => assertBudget(PROVIDER, peerB),
    error => (error as { code?: string }).code === 'REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED',
  );
  h.state.usedTokens = 20;
  assert.doesNotThrow(() => assertBudget(PROVIDER, peerB));

  h.state.ownerAlive = false;
  assert.throws(() => s1.captureOwner(), /owner rotated/);
  h.state.ownerAlive = true;

  const ownerCheck1 = s1.captureOwner();
  const readCheck1 = s1.captureReadOwner();
  const writableCheck1 = s1.captureWritable();
  assert.doesNotThrow(() => { ownerCheck1(); readCheck1(); writableCheck1(); });

  h.state.ownerScope = 'owner-scope-2';
  assert.equal(s1.runtimeKey(), null);
  assert.throws(() => ownerCheck1(), /Shared provider joint session expired/);
  assert.throws(() => readCheck1(), /Shared provider joint session expired/);
  assert.throws(() => writableCheck1(), /Shared provider joint session expired/);
  assert.throws(() => s1.captureOwner(), /Shared provider joint session expired/);
  assert.throws(() => s1.captureWritable(), /Shared provider joint session expired/);
  assert.throws(() => s1.assertPluginEngineBudget(PROVIDER, MEMBER_B), /Shared provider joint session expired/);
  assert.equal(s1.delegation, null);

  const s2 = h.adapter.live();
  assert.ok(s2);
  assert.notEqual(s2, s1);
  assert.equal(s2.ownerScope, 'owner-scope-2');
  assert.equal(s2.runtimeKey(), 'rk-2');
  assert.doesNotThrow(() => s2.assertPluginEngineBudget(PROVIDER, MEMBER_B));

  h.state.ownerDeviceId = 'owner-dev-2';
  assert.equal(s2.runtimeKey(), null);
  assert.throws(() => s2.assertPluginEngineBudget(PROVIDER, MEMBER_B), /Shared provider joint session expired/);

  assert.throws(() => createHostShareJointInboundSession({} as never), /requires all joint session ports/);
});

test('ABA relay reconnect and admission epoch reset rotate runtimeKey and fence writable checks without churning on benign roster refreshes', async () => {
  const peerA = providerShareGuestPeer(SHARE_ID, MEMBER_A, 'guest-dev-a');
  let admissionEpoch = 1;
  let reconnectEpoch = 0;
  let lifecycleRevision = 1;
  let snapshotRevision = 1;
  let hasGuests = true;
  let hasAccess = true;

  const access: ProviderShareAccessPort = {
    guestAccess: (peer: string) => (peer === peerA ? { shareId: SHARE_ID, memberId: MEMBER_A, providerId: PROVIDER } : null),
    ensureKnown: async () => {},
    hasShares: () => true,
  };

  const guest: OwnerInboundJointGuests['guest'] = {
    providerAccess: {
      resolve: async () => PROVIDER,
      isAllowed: () => true,
      models: async () => ['m1'],
      restricted: () => false,
    },
    bindGuestProviderRoute: async () => null,
    captureGuestExecution: () => ({
      current: () => true,
      recordGuestUsage: () => {},
    }),
    reshare: {
      canUse: () => true,
      sync: async () => ({ entries: [] }),
      allows: () => true,
    },
  };

  const loaded: readonly ProviderShareOwned[] = [{
    shareId: SHARE_ID,
    providerId: PROVIDER,
    providerLabel: 'Plugin A',
    hostDeviceId: 'owner-dev-1',
    createdAt: '2026-12-25T00:00:00.000Z',
    requests: [],
    members: [{
      memberId: MEMBER_A,
      displayName: 'Alice',
      avatarUrl: null,
      region: 'global',
      status: 'active',
      joinedAt: '2026-12-25T00:00:00.000Z',
    }],
  }];

  const guests: OwnerInboundJointGuests = {
    lifecycle: { effects: { pruneReshares: async (_m, check) => { check(); } } },
    admission: {
      view: {
        loaded: () => loaded,
        accessStamp: () => `${admissionEpoch}:${reconnectEpoch}:${lifecycleRevision}:${snapshotRevision}`,
      },
      get access() { return hasAccess ? access : undefined; },
      state: () => ({ phase: 'ready', epoch: admissionEpoch }),
    },
    guest,
  };

  const active: OwnerInboundJointActiveSession = {
    command: {
      lifecycle: {
        runtimeKey: () => 'rk-constant',
        loaded: () => loaded,
        accessStamp: () => `${reconnectEpoch}:${lifecycleRevision}:${snapshotRevision}`,
      },
      owner: { capture: () => () => {} },
    },
    writable: () => true,
    reconciled: () => true,
    check: () => {},
  };

  const joint: OwnerInboundJointSource = {
    isAttached: () => true,
    current: () => active,
    authority: { capture: () => ({ check() {} }) },
    usage: {
      reader: () => ({
        memberTokenSnapshot: () => ({
          available: true,
          windowStart: '2026-11-26',
          windowEnd: '2026-12-25',
          nextWindowAt: Date.now() + 86_400_000,
          models: [],
        }),
      }),
    },
    get guests() { return hasGuests ? guests : undefined; },
  };

  const models = {
    read: () => ({ models: ['m1'], providerModels: null, memberBudget: null, memberTokenLimit: null, ownerTokenLimit: null }),
    allows: () => true,
  };

  assert.throws(
    () => createHostShareJointInboundSession({
      joint,
      ownerScope: () => 'owner-scope-1',
      ownerDeviceId: () => 'owner-dev-1',
      models,
      policyRevision: () => 1,
      modelAvailable: () => true,
      delegation: 'invalid' as never,
    }),
    /requires all joint session ports/,
  );

  const adapter = createHostShareJointInboundSession({
    joint,
    ownerScope: () => 'owner-scope-1',
    ownerDeviceId: () => 'owner-dev-1',
    models,
    policyRevision: () => 1,
    modelAvailable: () => true,
  });

  const inbound = createProviderShareOwnerInboundCore(adapter.live, {
    current: () => true,
    assertCurrent() {},
    refuseWhileHeld() {},
    isControllerAuthorized: () => true,
    pluginEngines: {
      supportsHostToolsOnly: () => true,
      isOffered: () => true,
      start: async () => ({ stop: async () => {} } as never),
    },
    pluginRemoteUse: {
      isOfferedToGuests: () => true,
      isModelTurnedOff: () => false,
    },
  });

  const s1 = adapter.live()!;
  const initialKey = s1.runtimeKey();
  assert.ok(initialKey);
  assert.equal(inbound.remoteAgentHostDeps.pluginEngines!.canUse!(peerA), true);

  const writableBeforeReconnect = s1.captureWritable();
  assert.doesNotThrow(() => writableBeforeReconnect());

  snapshotRevision++;
  assert.equal(s1.runtimeKey(), initialKey, 'benign roster refresh must not churn runtimeKey or generationEpoch');
  assert.doesNotThrow(() => writableBeforeReconnect());

  const runHostControl = {
    revalidated: 0,
    aborted: [] as string[],
    async revalidateModelAccess() { this.revalidated++; },
    async abortControllers(match: (controller: string) => boolean) {
      if (match(peerA)) this.aborted.push(peerA);
    },
    async abortReshare() {},
  };
  assert.equal(await inbound.noteGenerationChange(runHostControl), false);

  reconnectEpoch += 2;
  const keyAfterReconnect = s1.runtimeKey();
  assert.ok(keyAfterReconnect && keyAfterReconnect !== initialKey, 'relay reconnect must rotate runtimeKey even when lifecycle.runtimeKey stays constant');
  assert.throws(() => writableBeforeReconnect(), /Shared provider joint session expired/);
  assert.equal(await inbound.noteGenerationChange(runHostControl), true);
  assert.equal(runHostControl.revalidated, 1);
  assert.deepEqual(runHostControl.aborted, [peerA]);

  const writableBeforeAdmissionReset = s1.captureWritable();
  admissionEpoch++;
  const keyAfterAdmissionReset = s1.runtimeKey();
  assert.ok(keyAfterAdmissionReset && keyAfterAdmissionReset !== keyAfterReconnect);
  assert.throws(() => writableBeforeAdmissionReset(), /Shared provider joint session expired/);
  assert.equal(await inbound.noteGenerationChange(runHostControl), true);
  assert.equal(runHostControl.revalidated, 2);

  hasAccess = false;
  assert.equal(s1.runtimeKey(), null);
  assert.throws(() => s1.captureOwner(), /Shared provider joint session expired/);
  assert.throws(() => s1.assertPluginEngineBudget(PROVIDER, MEMBER_A), /Shared provider joint session expired/);
  hasAccess = true;
  hasGuests = false;
  assert.equal(s1.runtimeKey(), null);
  assert.throws(() => s1.captureWritable(), /Shared provider joint session expired/);
});
