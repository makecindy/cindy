import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProviderShareOwned } from '@cindy/device-link';
import type { ProviderShareAccessPort } from '../../../../desktop/src/main/device-link/dispatch.js';
import type { ProviderShareMemberTokenLimit } from '../../../../desktop/src/shared/providerShareBudget.js';
import type { OwnerInboundShareSession } from './providerShareOwnerInboundCore.js';
import {
  createOwnerInboundJointSession,
  type OwnerInboundJointActiveSession,
  type OwnerInboundJointDelegationPort,
  type OwnerInboundJointGuests,
  type OwnerInboundJointSource,
} from './providerShareOwnerInboundJointCore.js';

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
