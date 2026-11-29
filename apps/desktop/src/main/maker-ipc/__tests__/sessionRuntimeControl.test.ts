import { afterEach, describe, expect, it } from 'vitest';
import { PROVIDER_MODEL_CATALOG, type CatalogModel, type ProviderView } from '@cindy/model-providers';
import { clearAllSessionRuntimeAxes, getSessionEffort, setSessionEffort } from '../../maker-host/session-effort-store.js';
import { buildDeferredRuntimeSelectionProfile } from '../../../shared/runtimeModelSwitchGate';
import { getSessionProvider, setSessionProvider } from '../../maker-host/session-provider-store.js';

import {
  acceptSessionRuntimeAxisMutation,
  acceptSessionRuntimeMutation,
  applySessionRuntimeOverrideForStart,
  cancelPendingSessionRuntimeMutation,
  captureSessionRuntimeControlOwnerEpoch,
  clearAllSessionRuntimeControlStates,
  clearOwnerScopedSessionRuntimeSelection,
  clearSessionRuntimeControlState,
  deferSessionRuntimeAxisMutation,
  getSessionRuntimeControlSnapshot,
  isPendingSessionRuntimeRouteExplicit,
  mergeSessionRuntimeProfilePatch,
  pickSessionRuntimeFallback,
  projectSessionRuntimeControl,
  recordFailedSessionRuntimeFallbackCandidate,
  recordRecoveredSessionRuntimeMutation,
  recordRecoveredSessionRuntimeAxisMutation,
  recordSessionRuntimeRouteChange,
  recordUserSessionRuntimeAxisMutation,
  recordUserSessionRuntimeMutation,
  remapSessionRuntimeProvider,
  resolveCompatibleSessionRuntimeAxisPatch,
  resolveSessionRuntimeAxes,
  resolveSessionRuntimeRefreshEffort,
  sanitizeRouteChangeReason,
  sessionRuntimeControlOwnerEpochMatches,
  sessionRuntimeGenerationMatches,
  settlePendingSessionRuntimeMutation,
  startSessionRuntimeFallbackTurn,
  type SessionRuntimeProfile,
} from '../sessionRuntimeControl.js';

afterEach(() => {
  clearAllSessionRuntimeControlStates();
  clearAllSessionRuntimeAxes();
});

const current: SessionRuntimeProfile = {
  agentKind: 'codex',
  model: 'gpt-main',
  providerId: 'openai',
  effort: 'high',
  fastMode: true,
};

// Regression from PR #12130: a cold start after a device switch must use the
// committed route. The display regression alone did not exercise bootstrap.
describe('applySessionRuntimeOverrideForStart', () => {
  it.each([
    { previousDevice: 'shared', startDevice: null },
    { previousDevice: undefined, startDevice: 'shared' },
  ])('ignores an override from $previousDevice when starting on $startDevice', ({ previousDevice, startDevice }) => {
    const id = 'switched-task';
    acceptSessionRuntimeMutation({
      sessionId: id, source: 'fallback', deferred: false,
      profile: { ...current, agentDeviceId: previousDevice },
    });
    const start = { id, ...current, agentDeviceId: startDevice, model: 'committed-model',
      providerId: 'committed-provider', effort: 'medium' as const, fastMode: false };
    const committed = { ...start };
    expect(applySessionRuntimeOverrideForStart(start, false)).toBeNull();
    expect(start).toEqual(committed);
  });

  it.each([
    { agentDeviceId: 'shared', startDevice: 'shared', groupDecidesSource: true },
    { agentDeviceId: undefined, startDevice: null, groupDecidesSource: false },
  ])('applies same-computer overrides while honoring provider group assignment ($startDevice)',
    ({ agentDeviceId, startDevice, groupDecidesSource }) => {
      const id = 'same-computer-task';
      const profile = { ...current, agentDeviceId };
      acceptSessionRuntimeMutation({ sessionId: id, source: 'fallback', deferred: false, profile });
      const start = { id, ...current, agentDeviceId: startDevice, model: 'assigned-model',
        providerId: 'assigned-provider', effort: 'medium' as const, fastMode: false };
      expect(applySessionRuntimeOverrideForStart(start, groupDecidesSource)).toEqual(profile);
      expect(start).toMatchObject({
        model: profile.model, providerId: groupDecidesSource ? 'assigned-provider' : profile.providerId,
        effort: profile.effort, fastMode: profile.fastMode,
      });
    });
});

// Rule: a committed account change drops every task's owner-scoped runtime selection (the desktop's
// app session commit boundary; the Node Host's boundary hook calls the same step). Gap: the three
// clears were inline in bootstrap-electron.ts and the Host had none, so an override survived a
// sign-out. Minimal failing input: a provider, an effort and an accepted override, then the clear.
describe('clearOwnerScopedSessionRuntimeSelection', () => {
  it('drops the task provider, its runtime axes and its runtime control, and moves the owner epoch', () => {
    const epoch = captureSessionRuntimeControlOwnerEpoch();
    setSessionProvider('owner-task', 'prov-a');
    setSessionEffort('owner-task', 'high');
    acceptSessionRuntimeMutation({ sessionId: 'owner-task', source: 'fallback', profile: { ...current, providerId: 'prov-b' }, deferred: false });
    expect(getSessionRuntimeControlSnapshot('owner-task').effectiveOverride).not.toBeNull();
    clearOwnerScopedSessionRuntimeSelection();
    expect(getSessionProvider('owner-task')).toBeNull();
    expect(getSessionEffort('owner-task')).toBeNull();
    expect(getSessionRuntimeControlSnapshot('owner-task').effectiveOverride).toBeNull();
    expect(sessionRuntimeControlOwnerEpochMatches(epoch)).toBe(false);
  });
});

function provider(
  id: string,
  models: Array<{
    id: string;
    defaults?: boolean;
    efforts?: SessionRuntimeProfile['effort'][];
    fast?: boolean;
    group?: string;
    mode?: string;
  }>,
  source: 'builtin' | 'user' = 'builtin',
): ProviderView {
  return {
    id,
    name: id,
    source,
    connected: true,
    agents: ['codex'],
    auth: { method: 'none' },
    routing: { codex: { wireProtocol: 'openai-responses' } },
    models: {
      codex: models.map((model) => ({
        id: model.id,
        name: model.id,
        contextWindow: 100_000,
        efforts: (model.efforts ?? ['medium']) as never,
        defaultEffort: (model.efforts?.[0] ?? 'medium') as never,
        supportsFastMode: model.fast,
        ...(model.group ? { group: model.group } : {}),
        ...(model.mode ? { mode: model.mode } : {}),
        ...(model.defaults ? { newSessionDefault: ['codex'] } : {}),
      })),
    },
  } as unknown as ProviderView;
}

describe('session runtime control state', () => {
  // Unit #10271: account handoff must not clear Agent-selected model/axes or a
  // different pending target. Existing recovery APIs reset that state wholesale.
  it.each(['same-route', 'other-route', 'other-provider', 'no-override', 'stale-owner', 'stale-generation'] as const)(
    'remaps only the admitted runtime provider with owner/generation fencing (%s)', mode => {
      const sessionId = 'account-handoff';
      const profile = { ...current, providerId: mode === 'other-provider' ? 'another-provider' : 'openai-old' };
      if (mode !== 'no-override') {
        acceptSessionRuntimeMutation({ sessionId, source: 'fallback', profile, deferred: false });
        acceptSessionRuntimeMutation({ sessionId, source: 'fallback', deferred: true, thinking: false,
          profile: { ...profile, effort: 'max', ...(mode === 'other-route' ? { model: 'other-model' } : {}) } });
      }
      const owner = captureSessionRuntimeControlOwnerEpoch();
      const before = getSessionRuntimeControlSnapshot(sessionId);
      if (mode === 'stale-owner') clearAllSessionRuntimeControlStates();
      const expected = getSessionRuntimeControlSnapshot(sessionId);
      const result = remapSessionRuntimeProvider({ sessionId, fromProviderId: 'openai-old', toProviderId: 'openai',
        expectedOwnerEpoch: owner, expectedGeneration: before.generation + (mode === 'stale-generation' ? 1 : 0) });
      if (mode === 'stale-owner' || mode === 'stale-generation') {
        expect(result).toBeNull();
        expect(getSessionRuntimeControlSnapshot(sessionId)).toEqual(expected);
      } else if (mode === 'no-override') {
        expect(result).toBe(before.generation + 1);
        expect(getSessionRuntimeControlSnapshot(sessionId)).toEqual({ ...before, generation: before.generation + 1 });
        expect(sessionRuntimeGenerationMatches(sessionId, before.generation)).toBe(false);
      } else if (mode === 'other-provider') {
        expect(result).toBe(before.generation + 1);
        expect(getSessionRuntimeControlSnapshot(sessionId)).toEqual({ ...before, generation: before.generation + 1,
          pending: { ...before.pending!, generation: before.generation + 1 } });
      } else {
        expect(getSessionRuntimeControlSnapshot(sessionId)).toEqual({ ...before, generation: before.generation + 1,
          effectiveOverride: { ...profile, providerId: 'openai' }, pending: { ...before.pending!,
            generation: before.generation + 1, profile: { ...before.pending!.profile,
              providerId: mode === 'same-route' ? 'openai' : 'openai-old' } } });
        expect(sessionRuntimeGenerationMatches(sessionId, before.generation)).toBe(false);
      }
    });

  it('uses one monotonic generation for deferred and settled mutations', () => {
    const sessionId = 'runtime-generation';
    expect(sessionRuntimeGenerationMatches(sessionId, 0)).toBe(true);
    const generation = acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: current,
      deferred: true,
    });
    expect(generation).toBe(1);
    expect(settlePendingSessionRuntimeMutation(sessionId, generation)).toBe(true);
    expect(getSessionRuntimeControlSnapshot(sessionId)).toMatchObject({
      generation: 1,
      pending: null,
      effectiveOverride: current,
    });
  });

  it('deferred pending profile keeps the clicked high + Fast until settle', () => {
    const sessionId = 'runtime-pending-keeps-axes';
    const selected: SessionRuntimeProfile = {
      agentKind: 'claude-code',
      model: 'claude-fable-5',
      providerId: 'cindy',
      effort: 'high',
      fastMode: true,
    };
    const generation = acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: selected,
      deferred: true,
    });
    expect(getSessionRuntimeControlSnapshot(sessionId).pending).toMatchObject({
      generation,
      profile: selected,
    });
    expect(settlePendingSessionRuntimeMutation(sessionId, generation)).toBe(true);
    expect(getSessionRuntimeControlSnapshot(sessionId)).toMatchObject({
      pending: null,
      effectiveOverride: selected,
    });
  });

  it('a user selection invalidates pending and fallback state', () => {
    const sessionId = 'runtime-user-wins';
    acceptSessionRuntimeMutation({
      sessionId,
      source: 'fallback',
      profile: current,
      deferred: true,
    });
    const generation = recordUserSessionRuntimeMutation(sessionId);
    expect(getSessionRuntimeControlSnapshot(sessionId)).toMatchObject({
      generation,
      pending: null,
      effectiveOverride: null,
      fallbackHop: 0,
      visitedRoutes: [],
    });
  });

  it('rejects a stale generation after a newer user mutation', () => {
    const sessionId = 'runtime-stale-generation';
    const observed = getSessionRuntimeControlSnapshot(sessionId).generation;
    recordUserSessionRuntimeMutation(sessionId);
    expect(sessionRuntimeGenerationMatches(sessionId, observed)).toBe(false);
  });

  it('a user effort change keeps an active temporary route but invalidates fallback progress', () => {
    const sessionId = 'runtime-user-axis';
    acceptSessionRuntimeMutation({
      sessionId,
      source: 'fallback',
      profile: current,
      deferred: false,
    });
    recordUserSessionRuntimeAxisMutation(sessionId, { effort: 'max' });
    expect(getSessionRuntimeControlSnapshot(sessionId)).toMatchObject({
      effectiveOverride: { ...current, effort: 'max' },
      pending: null,
      fallbackHop: 0,
      visitedRoutes: [],
    });
  });

  it('preserves a deferred route when a user changes one runtime axis', () => {
    const sessionId = 'runtime-user-axis-pending';
    const pending = { ...current, model: 'gpt-next', providerId: 'xd', fastMode: false };
    const firstGeneration = acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: pending,
      deferred: true,
    });

    const secondGeneration = recordUserSessionRuntimeAxisMutation(sessionId, {
      fastMode: true,
    });

    expect(secondGeneration).toBe(firstGeneration + 1);
    expect(getSessionRuntimeControlSnapshot(sessionId)).toMatchObject({
      generation: secondGeneration,
      effectiveOverride: null,
      pending: {
        generation: secondGeneration,
        source: 'agent',
        profile: { ...pending, fastMode: true },
      },
      fallbackHop: 0,
      visitedRoutes: [],
    });
  });

  it('applies an Agent axis patch without replacing its accepted pending route', () => {
    const sessionId = 'runtime-agent-axis-pending';
    const live = { ...current, model: 'gpt-live' };
    const pending = { ...current, model: 'gpt-next', providerId: 'xd', fastMode: false };
    acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: live,
      deferred: false,
    });
    const pendingGeneration = acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: pending,
      deferred: true,
    });

    const generation = acceptSessionRuntimeAxisMutation({
      sessionId,
      source: 'agent',
      profile: { ...live, effort: 'max' },
      pendingPatch: { effort: 'max' },
    });

    expect(generation).toBe(pendingGeneration + 1);
    expect(getSessionRuntimeControlSnapshot(sessionId)).toMatchObject({
      generation,
      effectiveOverride: { ...live, effort: 'max' },
      pending: {
        generation,
        source: 'agent',
        profile: { ...pending, effort: 'max' },
      },
    });
    expect(isPendingSessionRuntimeRouteExplicit(sessionId, generation)).toBe(true);
  });

  it('records an Agent axis-only override when the live profile started from baseline', () => {
    const generation = acceptSessionRuntimeAxisMutation({
      sessionId: 'runtime-agent-axis-baseline',
      source: 'agent',
      profile: { ...current, effort: 'max' },
      pendingPatch: { effort: 'max' },
    });

    expect(getSessionRuntimeControlSnapshot('runtime-agent-axis-baseline')).toMatchObject({
      generation,
      effectiveOverride: { ...current, effort: 'max' },
      pending: null,
    });
  });

  it('defers an Agent axis-only patch without changing the busy live profile', () => {
    const sessionId = 'runtime-agent-axis-busy';
    acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: current,
      deferred: false,
    });

    const generation = deferSessionRuntimeAxisMutation({
      sessionId,
      source: 'agent',
      effectiveProfile: current,
      pendingPatch: { effort: 'max' },
    });

    expect(getSessionRuntimeControlSnapshot(sessionId)).toMatchObject({
      generation,
      effectiveOverride: current,
      pending: {
        generation,
        source: 'agent',
        profile: { ...current, effort: 'max' },
      },
    });
    expect(isPendingSessionRuntimeRouteExplicit(sessionId, generation)).toBe(false);
  });

  it('patches an accepted deferred route while keeping the effective route unchanged', () => {
    const sessionId = 'runtime-agent-axis-busy-with-route';
    const effective = { ...current, model: 'gpt-live', providerId: 'openai' };
    const pending = { ...current, model: 'gpt-next', providerId: 'xd', fastMode: false };
    acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: effective,
      deferred: false,
    });
    const pendingGeneration = acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: pending,
      deferred: true,
    });

    const generation = deferSessionRuntimeAxisMutation({
      sessionId,
      source: 'agent',
      effectiveProfile: effective,
      pendingPatch: { effort: 'max' },
    });

    expect(generation).toBe(pendingGeneration + 1);
    expect(getSessionRuntimeControlSnapshot(sessionId)).toMatchObject({
      generation,
      effectiveOverride: effective,
      pending: {
        generation,
        source: 'agent',
        profile: { ...pending, effort: 'max' },
      },
    });
    expect(isPendingSessionRuntimeRouteExplicit(sessionId, generation)).toBe(true);
  });

  it('keeps the Pi thinking intent when an axis-only patch defers the selection', () => {
    const sessionId = 'runtime-agent-axis-busy-thinking';
    acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: current,
      deferred: false,
    });

    // 用户明确关掉思考：延期期间必须把这个意图留在 pending 里，否则结算重放时
    // Pi 收不到 thinkingEnabled，档位就会跨模型漂移（原症状）。
    const generation = deferSessionRuntimeAxisMutation({
      sessionId,
      source: 'agent',
      effectiveProfile: current,
      pendingPatch: { effort: 'max' },
      thinking: false,
    });

    expect(getSessionRuntimeControlSnapshot(sessionId)).toMatchObject({
      generation,
      pending: {
        generation,
        profile: { ...current, effort: 'max' },
        thinking: false,
      },
    });
  });

  it('preserves an already staged thinking intent when a later axis patch omits it', () => {
    const sessionId = 'runtime-agent-axis-keeps-thinking';
    const pending = { ...current, model: 'gpt-next', providerId: 'xd' };
    acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: current,
      deferred: true,
      thinking: true,
    });

    const generation = deferSessionRuntimeAxisMutation({
      sessionId,
      source: 'agent',
      effectiveProfile: current,
      pendingPatch: { effort: 'max' },
    });

    expect(getSessionRuntimeControlSnapshot(sessionId)).toMatchObject({
      generation,
      pending: { generation, thinking: true },
    });
  });

  it('inherits a staged thinking intent when a later deferred click cannot resolve one', () => {
    const sessionId = 'runtime-deferred-inherits-thinking';
    acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: current,
      deferred: true,
      thinking: false,
    });

    // 同一个目标下的第二次延期点击算不出意图（undefined）：继承上一次明确表达，
    // 不静默清空。
    const generation = acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: { ...current, effort: 'max' },
      deferred: true,
    });

    expect(getSessionRuntimeControlSnapshot(sessionId)).toMatchObject({
      generation,
      pending: { generation, thinking: false },
    });

    // 明确意图仍然以本次为准（不被继承值反向覆盖）。
    const replaced = acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: { ...current, model: 'gpt-next-2' },
      deferred: true,
      thinking: true,
    });
    expect(getSessionRuntimeControlSnapshot(sessionId)).toMatchObject({
      generation: replaced,
      pending: { generation: replaced, thinking: true },
    });
  });

  it('does not inherit a staged thinking intent when the deferred target changes', () => {
    const sessionId = 'runtime-deferred-target-changed-thinking';
    acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: current,
      deferred: true,
      thinking: false,
    });

    // 换到另一个模型（旧客户端未带思考字段）：旧模型的开关不适用，不能继承，
    // 否则结算回放会把模型 B 的思考关掉。
    const generation = acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: { ...current, model: 'gpt-next', providerId: 'xd' },
      deferred: true,
    });

    expect(getSessionRuntimeControlSnapshot(sessionId)).toMatchObject({
      generation,
      pending: { generation },
    });
    expect(
      getSessionRuntimeControlSnapshot(sessionId).pending?.thinking,
    ).toBeUndefined();
  });

  it('updates the live override and deferred route when a user changes one runtime axis', () => {
    const sessionId = 'runtime-user-axis-effective-and-pending';
    const effective = { ...current, model: 'gpt-live', providerId: 'openai' };
    const pending = { ...current, model: 'gpt-next', providerId: 'xd', fastMode: false };
    acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: effective,
      deferred: false,
    });
    const pendingGeneration = acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: pending,
      deferred: true,
    });

    const generation = recordUserSessionRuntimeAxisMutation(sessionId, {
      fastMode: true,
      effort: 'max',
    });

    expect(generation).toBe(pendingGeneration + 1);
    expect(getSessionRuntimeControlSnapshot(sessionId)).toMatchObject({
      generation,
      effectiveOverride: { ...effective, fastMode: true, effort: 'max' },
      pending: {
        generation,
        source: 'agent',
        profile: { ...pending, fastMode: true, effort: 'max' },
      },
    });
  });

  it('keeps pending axes compatible while applying the user patch to the live override', () => {
    const sessionId = 'runtime-user-axis-incompatible-pending';
    const effective = { ...current, model: 'gpt-live' };
    const pending = {
      ...current,
      model: 'gpt-fixed',
      providerId: 'xd',
      effort: null,
      fastMode: false,
    };
    acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: effective,
      deferred: false,
    });
    acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: pending,
      deferred: true,
    });

    recordUserSessionRuntimeAxisMutation(
      sessionId,
      { effort: 'ultra', fastMode: true },
      { effort: null, fastMode: false },
    );

    expect(getSessionRuntimeControlSnapshot(sessionId)).toMatchObject({
      effectiveOverride: { ...effective, effort: 'ultra', fastMode: true },
      pending: { profile: pending },
    });
  });

  it('cancels only the unchanged pending generation after settlement fails', () => {
    const sessionId = 'runtime-cancel-pending';
    const effective = { ...current, model: 'gpt-live' };
    acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: effective,
      deferred: false,
    });
    const generation = acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: { ...current, model: 'gpt-next' },
      deferred: true,
    });

    expect(cancelPendingSessionRuntimeMutation(sessionId, generation - 1)).toBe(false);
    expect(cancelPendingSessionRuntimeMutation(sessionId, generation)).toBe(true);
    expect(getSessionRuntimeControlSnapshot(sessionId)).toMatchObject({
      generation,
      effectiveOverride: effective,
      pending: null,
    });
    expect(cancelPendingSessionRuntimeMutation('runtime-missing', 0)).toBe(false);
    expect(getSessionRuntimeControlSnapshot('runtime-missing')).toMatchObject({
      generation: 0,
      effectiveOverride: null,
      pending: null,
    });
  });

  it('records an unavoidable live profile after persistence recovery fails', () => {
    const sessionId = 'runtime-persistence-recovery';
    const observedGeneration = getSessionRuntimeControlSnapshot(sessionId).generation;
    const generation = recordRecoveredSessionRuntimeMutation(sessionId, current);

    expect(generation).toBe(observedGeneration + 1);
    expect(getSessionRuntimeControlSnapshot(sessionId)).toMatchObject({
      generation,
      effectiveOverride: current,
      pending: null,
      fallbackHop: 0,
      visitedRoutes: [],
    });
    expect(sessionRuntimeGenerationMatches(sessionId, observedGeneration)).toBe(false);
  });

  it('records an unavoidable live axis while preserving a deferred route', () => {
    const sessionId = 'runtime-axis-recovery';
    const pending = { ...current, model: 'gpt-next', providerId: 'xd' };
    const pendingGeneration = acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: pending,
      deferred: true,
    });
    const live = { ...current, effort: 'high' as const };

    const generation = recordRecoveredSessionRuntimeAxisMutation(sessionId, live);

    expect(generation).toBe(pendingGeneration + 1);
    expect(getSessionRuntimeControlSnapshot(sessionId)).toMatchObject({
      generation,
      effectiveOverride: live,
      pending: { generation, source: 'agent', profile: pending },
    });
  });

  it('clears one terminal session without disturbing another runtime override', () => {
    acceptSessionRuntimeMutation({
      sessionId: 'runtime-clear-one',
      source: 'agent',
      profile: current,
      deferred: false,
    });
    acceptSessionRuntimeMutation({
      sessionId: 'runtime-keep-one',
      source: 'agent',
      profile: { ...current, model: 'gpt-other' },
      deferred: false,
    });

    clearSessionRuntimeControlState('runtime-clear-one');

    expect(getSessionRuntimeControlSnapshot('runtime-clear-one')).toMatchObject({
      generation: 0,
      effectiveOverride: null,
      pending: null,
    });
    expect(getSessionRuntimeControlSnapshot('runtime-keep-one').effectiveOverride).toMatchObject({
      model: 'gpt-other',
    });
  });

  it('clears every runtime override at an account boundary', () => {
    const previousOwnerEpoch = captureSessionRuntimeControlOwnerEpoch();
    acceptSessionRuntimeMutation({
      sessionId: 'runtime-owner-a',
      source: 'agent',
      profile: current,
      deferred: true,
    });
    acceptSessionRuntimeMutation({
      sessionId: 'runtime-owner-b',
      source: 'fallback',
      profile: { ...current, providerId: 'xd' },
      deferred: false,
    });

    clearAllSessionRuntimeControlStates();

    expect(getSessionRuntimeControlSnapshot('runtime-owner-a').generation).toBe(0);
    expect(getSessionRuntimeControlSnapshot('runtime-owner-b').generation).toBe(0);
    expect(sessionRuntimeControlOwnerEpochMatches(previousOwnerEpoch)).toBe(false);
    expect(sessionRuntimeControlOwnerEpochMatches(captureSessionRuntimeControlOwnerEpoch())).toBe(
      true,
    );
  });

  it('preserves null effort in a deferred fixed-effort switch', () => {
    const generation = acceptSessionRuntimeMutation({
      sessionId: 'runtime-fixed-effort',
      source: 'agent',
      profile: { ...current, effort: null },
      deferred: true,
    });

    expect(getSessionRuntimeControlSnapshot('runtime-fixed-effort').pending).toEqual({
      generation,
      source: 'agent',
      profile: { ...current, effort: null },
    });
  });

  it('composes a later partial patch on the already accepted pending profile', () => {
    const sessionId = 'runtime-compose-pending';
    const pending = { ...current, model: 'gpt-next', providerId: 'xd', fastMode: false };
    const firstGeneration = acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: pending,
      deferred: true,
    });
    const firstSnapshot = getSessionRuntimeControlSnapshot(sessionId);
    expect(firstSnapshot.pending?.generation).toBe(firstGeneration);

    const composed = mergeSessionRuntimeProfilePatch(firstSnapshot.pending!.profile, {
      fastMode: true,
    });
    const secondGeneration = acceptSessionRuntimeMutation({
      sessionId,
      source: 'agent',
      profile: composed,
      deferred: true,
    });
    expect(secondGeneration).toBe(firstGeneration + 1);
    expect(settlePendingSessionRuntimeMutation(sessionId, secondGeneration)).toBe(true);
    expect(getSessionRuntimeControlSnapshot(sessionId).effectiveOverride).toEqual({
      ...pending,
      fastMode: true,
    });
  });
});

describe('session runtime fallback selection', () => {
  // Unit regression for #11802: the real picker used to accept models that
  // the Pi transport recognizes as text-only without a top-level flag.
  it.each(['modalities', 'native descriptor'] as const)('excludes a Pi text-only candidate declared by %s', (declaration) => {
    const native = PROVIDER_MODEL_CATALOG.providers.deepseek.find(model => model.supportsImageInput === false)!;
    const modelId = declaration === 'native descriptor' ? native.id : 'fallback-model';
    const base = provider('text', [{ id: modelId }]);
    const candidate: CatalogModel = {
      ...base.models.codex![0]!,
      mode: 'chat',
      ...(declaration === 'modalities' ? { modalities: { input: ['text'], output: ['text'] } } : {}),
    };
    const piProvider: ProviderView = {
      ...base,
      agents: ['pi'],
      routing: { pi: {
        upstream: declaration === 'native descriptor' ? native.upstream : 'https://example.test/v1',
        authStrategy: 'none',
        wireProtocol: 'openai-chat',
      } },
      models: { pi: [candidate] },
    };
    expect(pickSessionRuntimeFallback({
      providers: [piProvider],
      current: { ...current, agentKind: 'pi', model: modelId, providerId: 'active' },
      visitedRoutes: [], maxHops: 2, currentHop: 0, hasImages: true,
    })).toBeNull();
  });

  it.each([
    [true, true, true, 'vision'],
    [true, false, true, 'unknown'],
    [true, false, false, undefined],
    [false, true, true, 'text'],
  ] as const)('picks an eligible Pi route with images=%s, visual=%s, unknown=%s', (hasImages, vision, unknown, expected) => {
    const piProvider = (id: string, supportsImageInput?: boolean, isDefault = false): ProviderView => {
      const base = provider(id, [{ id: isDefault ? 'alternative' : 'active' }]);
      return { ...base, agents: ['pi'], routing: { pi: { upstream: 'https://example.test/v1', authStrategy: 'none', wireProtocol: 'openai-chat' } },
        models: { pi: [{ ...base.models.codex![0]!, mode: 'chat', supportsImageInput,
        ...(isDefault ? { newSessionDefault: ['pi'] } : {}),
      }] } };
    };
    const providers = [piProvider('active', true), piProvider('text', false)];
    if (unknown) providers.push(piProvider('unknown'));
    if (vision) providers.push(piProvider('vision', true, true));
    const input = { providers, current: { ...current, agentKind: 'pi' as const, model: 'active', providerId: 'active' },
      visitedRoutes: [], maxHops: 2, currentHop: 0, hasImages };
    expect(pickSessionRuntimeFallback(input)?.providerId).toBe(expected);
  });

  it('normalizes a user axis patch against the pending target capabilities', () => {
    const fixed = provider('xd', [
      { id: 'gpt-fixed', efforts: [], fast: false },
    ]).models.codex![0]!;
    expect(
      resolveCompatibleSessionRuntimeAxisPatch({
        model: fixed,
        profile: { ...current, model: 'gpt-fixed', effort: null, fastMode: false },
        patch: { effort: 'ultra', fastMode: true },
      }),
    ).toEqual({ effort: null, fastMode: false });
  });

  it('tracks the route already tried when a companion falls back onto a plugin engine', () => {
    const sessionId = 'companion';
    const engine = { ...current, agentKind: 'acp' as const, providerId: 'acp-plugin:sample:engine', model: 'default', fastMode: false };
    const generation = acceptSessionRuntimeMutation({
      sessionId, source: 'fallback', previousProfile: current, profile: engine, deferred: false,
    });
    expect(getSessionRuntimeControlSnapshot(sessionId)).toMatchObject({
      generation, effectiveOverride: null, pending: null, fallbackHop: 1,
      visitedRoutes: ['codex\u0000openai\u0000gpt-main', 'acp\u0000acp-plugin:sample:engine\u0000default'],
    });
    expect(recordFailedSessionRuntimeFallbackCandidate(sessionId, generation - 1, current)).toBe(false);
  });
  it('skips a failed candidate without consuming a fallback hop or generation', () => {
    const sessionId = 'runtime-failed-candidate';
    const candidate = { ...current, providerId: 'xd' };
    const observed = getSessionRuntimeControlSnapshot(sessionId);

    expect(
      recordFailedSessionRuntimeFallbackCandidate(sessionId, observed.generation, candidate),
    ).toBe(true);
    const afterFailure = getSessionRuntimeControlSnapshot(sessionId);
    expect(afterFailure).toMatchObject({
      generation: observed.generation,
      fallbackHop: observed.fallbackHop,
      visitedRoutes: ['codex\u0000xd\u0000gpt-main'],
    });

    expect(
      pickSessionRuntimeFallback({
        providers: [
          provider('openai', [{ id: 'gpt-main' }]),
          provider('xd', [{ id: 'gpt-main' }]),
          provider('other', [{ id: 'gpt-main' }]),
        ],
        current,
        visitedRoutes: afterFailure.visitedRoutes,
        currentHop: afterFailure.fallbackHop,
        maxHops: 2,
      }),
    ).toMatchObject({ providerId: 'other', model: 'gpt-main' });
  });

  // Unit, 2026-11-26 smart-routing audit: the tried list used to be cleared only by a model change,
  // so a long task whose every source had failed once (A's quota, later B's) never failed over again,
  // even after A reset. Minimal input: A→B fallback, then a new turn. The fallback hop is kept: it
  // still tells that the task runs on a substitute.
  it('lets earlier failed sources take over again from the next turn on', () => {
    const sessionId = 'long-task';
    const other = { ...current, providerId: 'xd' };
    acceptSessionRuntimeMutation({ sessionId, source: 'fallback', previousProfile: current, profile: other, deferred: false });
    expect(getSessionRuntimeControlSnapshot(sessionId).visitedRoutes).toHaveLength(2);

    startSessionRuntimeFallbackTurn(sessionId);

    expect(getSessionRuntimeControlSnapshot(sessionId)).toMatchObject({ visitedRoutes: [], fallbackHop: 1 });
  });

  it('does not record a failed candidate against a stale generation', () => {
    const sessionId = 'runtime-stale-failed-candidate';
    const observed = getSessionRuntimeControlSnapshot(sessionId).generation;
    recordUserSessionRuntimeMutation(sessionId);

    expect(
      recordFailedSessionRuntimeFallbackCandidate(sessionId, observed, {
        ...current,
        providerId: 'xd',
      }),
    ).toBe(false);
    expect(getSessionRuntimeControlSnapshot(sessionId).visitedRoutes).toEqual([]);
  });

  it('admits Ultrafast only for the model copy advertising that tier', () => {
    const model = provider('openai', [{ id: 'gpt-6-astra', fast: true }]).models.codex![0]!;
    const request = { model, effort: null, fastMode: 'ultrafast' as const,
      effortExplicit: false, fastExplicit: true };
    expect(resolveSessionRuntimeAxes(request)).toEqual({ ok: false, reason: 'fast-unavailable' });
    expect(resolveSessionRuntimeAxes({ ...request, model: { ...model, supportsUltrafastMode: true } }))
      .toMatchObject({ ok: true, fastMode: 'ultrafast' });
    expect(resolveSessionRuntimeAxes({ ...request, fastExplicit: false }))
      .toMatchObject({ ok: true, fastMode: false });
  });

  // PR #6872: the store and override are cleared on a fixed-effort user switch,
  // while the NOT NULL row retains xhigh. Builder-only tests missed this lookup.
  // Unit tier: use the real store/control lifecycle and observe the refresh profile.
  it.each([false, true])('refresh preserves a cleared fixed effort (cold=%s)', (cold) => {
    const sessionId = 'runtime-refresh-fixed';
    const model = provider('xd', [{ id: 'fixed', efforts: [] }]).models.codex![0]!;
    if (!cold) {
      setSessionEffort(sessionId, 'xhigh');
      acceptSessionRuntimeMutation({ sessionId, source: 'agent', profile: current, deferred: false });
      setSessionEffort(sessionId, null);
      recordUserSessionRuntimeMutation(sessionId);
    }
    expect(getSessionRuntimeControlSnapshot(sessionId).effectiveOverride).toBeNull();
    const profile = buildDeferredRuntimeSelectionProfile({
      agentKind: 'pi', model: model.id, providerId: 'xd', currentFastMode: false,
      currentEffort: resolveSessionRuntimeRefreshEffort({ model,
        storedEffort: getSessionEffort(sessionId) as SessionRuntimeProfile['effort'],
        persistedEffort: 'xhigh' }),
    });
    expect(profile.effort).toBeNull();
  });

  it('keeps live adjustable effort and normalizes cold persisted effort', () => {
    const model = provider('xd', [{ id: 'adjustable', efforts: ['medium', 'xhigh'] }]).models.codex![0]!;
    expect(resolveSessionRuntimeRefreshEffort({ model, storedEffort: 'xhigh', persistedEffort: 'medium' }))
      .toBe('xhigh');
    expect(resolveSessionRuntimeRefreshEffort({ model, storedEffort: null, persistedEffort: 'ultra' }))
      .toBe('medium');
  });

  // #7449: null means unspecified even for a user selection. Unit tier exercises
  // the production resolver; previous cases covered only non-null/fixed axes.
  it.each([
    { defaultEffort: 'max' as const, expected: 'max' },
    { defaultEffort: null, expected: 'low' },
  ])('resolves unspecified user effort to $expected (default=$defaultEffort)', ({ defaultEffort, expected }) => {
    const model = {
      ...provider('kimi', [{ id: 'k3.1-pro', efforts: ['low', 'max'] }]).models.codex![0]!,
      defaultEffort,
    };
    expect(resolveSessionRuntimeAxes({
      model, effort: null, fastMode: false, effortExplicit: true, fastExplicit: true,
      allowFixedEffortPlaceholder: true,
    })).toEqual({ ok: true, effort: expected, fastMode: false });
  });

  it('rejects explicit unsupported axes and normalizes inherited axes', () => {
    const model = provider('xd', [
      { id: 'gpt-main', efforts: ['medium'], fast: false },
    ]).models.codex![0]!;
    const fixedEffortModel = provider('xd', [
      { id: 'gpt-fixed', efforts: [], fast: false },
    ]).models.codex![0]!;
    expect(
      resolveSessionRuntimeAxes({
        model,
        effort: 'ultra',
        fastMode: false,
        effortExplicit: true,
        fastExplicit: false,
      }),
    ).toEqual({ ok: false, reason: 'effort-unavailable' });
    expect(
      resolveSessionRuntimeAxes({
        model,
        effort: 'high',
        fastMode: true,
        effortExplicit: false,
        fastExplicit: false,
      }),
    ).toEqual({ ok: true, effort: 'medium', fastMode: false });
    expect(
      resolveSessionRuntimeAxes({
        model: fixedEffortModel,
        effort: 'low',
        fastMode: false,
        effortExplicit: true,
        fastExplicit: false,
      }),
    ).toEqual({ ok: false, reason: 'effort-unavailable' });
    expect(
      resolveSessionRuntimeAxes({
        model: fixedEffortModel,
        effort: 'low',
        fastMode: false,
        effortExplicit: true,
        fastExplicit: false,
        allowFixedEffortPlaceholder: true,
      }),
    ).toEqual({ ok: true, effort: null, fastMode: false });
  });

  it('prefers the same model on another connected source', () => {
    const result = pickSessionRuntimeFallback({
      providers: [
        provider('openai', [{ id: 'gpt-main' }]),
        provider('xd', [{ id: 'gpt-main', efforts: ['medium'], fast: false }]),
        provider('other', [{ id: 'recommended', defaults: true }]),
      ],
      current,
      visitedRoutes: [],
      currentHop: 0,
      maxHops: 2,
    });
    expect(result).toMatchObject({
      providerId: 'xd',
      model: 'gpt-main',
      effort: 'medium',
      fastMode: false,
    });
  });

  it('skips an exact-name bridge and keeps searching native Responses defaults', () => {
    const bridge = provider('bridge', [{ id: 'gpt-main' }]);
    bridge.routing.codex!.wireProtocol = 'openai-chat';
    const result = pickSessionRuntimeFallback({
      providers: [provider('openai', [{ id: 'gpt-main' }]), bridge,
        provider('native', [{ id: 'recommended', defaults: true }])],
      current, visitedRoutes: [], currentHop: 0, maxHops: 2,
    });
    expect(result).toMatchObject({ providerId: 'native', model: 'recommended' });
  });

  it('honors explicit model routes over provider defaults on both sides of fallback', () => {
    const source = provider('openai', [{ id: 'gpt-main' }]);
    source.routing.codex!.wireProtocol = 'openai-chat';
    source.models.codex![0]!.route = {
      baseUrl: 'https://example.com/v1', wireProtocol: 'openai-responses',
    };
    const chat = provider('chat', [{ id: 'gpt-main' }]);
    chat.routing.codex!.wireProtocol = 'openai-chat';
    const native = provider('native', [{ id: 'gpt-main' }]);
    native.routing.codex!.wireProtocol = 'openai-chat';
    native.models.codex![0]!.route = {
      baseUrl: 'https://example.com/v1', wireProtocol: 'openai-responses',
    };
    expect(pickSessionRuntimeFallback({
      providers: [source, chat, native],
      current, visitedRoutes: [], currentHop: 0, maxHops: 2,
    })).toMatchObject({ providerId: 'native', model: 'gpt-main' });

    const bridge = provider('bridge', [{ id: 'gpt-main' }]);
    bridge.models.codex![0]!.route = {
      baseUrl: 'https://example.com/v1', wireProtocol: 'openai-chat',
    };
    expect(pickSessionRuntimeFallback({
      providers: [provider('openai', [{ id: 'gpt-main' }]), bridge],
      current, visitedRoutes: [], currentHop: 0, maxHops: 2,
    })).toBeNull();
  });

  it('honors model-level bridge overrides and fails closed without the current route', () => {
    const mixed = provider('mixed', [{ id: 'gpt-main' }]);
    mixed.models.codex![0]!.codexCompatibilityWireProtocol = 'openai-chat';
    for (const providers of [
      [provider('openai', [{ id: 'gpt-main' }]), mixed],
      [provider('native', [{ id: 'gpt-main' }])],
    ]) {
      expect(pickSessionRuntimeFallback({
        providers, current, visitedRoutes: [], currentHop: 0, maxHops: 2,
      })).toBeNull();
    }
  });

  it('ignores disconnected sources even when they offer the same model', () => {
    const disconnected = provider('disconnected', [{ id: 'gpt-main' }]);
    disconnected.connected = false;
    expect(
      pickSessionRuntimeFallback({
        providers: [provider('openai', [{ id: 'gpt-main' }]), disconnected],
        current,
        visitedRoutes: [],
        currentHop: 0,
        maxHops: 2,
      }),
    ).toBeNull();
  });

  it('uses only an explicitly declared same-harness default after exact-name routes', () => {
    const providers = [
      provider('openai', [{ id: 'gpt-main' }]),
      provider('xd', [{ id: 'arbitrary-first' }, { id: 'recommended', defaults: true }]),
    ];
    expect(
      pickSessionRuntimeFallback({
        providers,
        current,
        visitedRoutes: [],
        currentHop: 0,
        maxHops: 2,
      }),
    ).toMatchObject({ providerId: 'xd', model: 'recommended' });
  });

  it('skips non-chat exact-name and default candidates before later usable routes', () => {
    expect(
      pickSessionRuntimeFallback({
        providers: [
          provider('openai', [{ id: 'gpt-main' }]),
          provider('image-copy', [{ id: 'gpt-main', mode: 'image_generation' }]),
          provider('chat-copy', [{ id: 'gpt-main' }]),
        ],
        current,
        visitedRoutes: [],
        currentHop: 0,
        maxHops: 2,
      }),
    ).toMatchObject({ providerId: 'chat-copy', model: 'gpt-main' });

    expect(
      pickSessionRuntimeFallback({
        providers: [
          provider('openai', [{ id: 'gpt-main' }]),
          provider('image-default', [
            { id: 'image-recommended', defaults: true, mode: 'image_generation' },
          ]),
          provider('chat-default', [{ id: 'chat-recommended', defaults: true }]),
        ],
        current,
        visitedRoutes: [],
        currentHop: 0,
        maxHops: 2,
      }),
    ).toMatchObject({ providerId: 'chat-default', model: 'chat-recommended' });
  });

  it('keeps custom-group models selectable for a user provider', () => {
    expect(
      pickSessionRuntimeFallback({
        providers: [
          provider('openai', [{ id: 'gpt-main' }]),
          provider(
            'custom',
            [{ id: 'gpt-image-custom', defaults: true, group: 'custom:custom' }],
            'user',
          ),
        ],
        current,
        visitedRoutes: [],
        currentHop: 0,
        maxHops: 2,
      }),
    ).toMatchObject({ providerId: 'custom', model: 'gpt-image-custom' });
  });

  it('stops at the hop limit and never revisits a route', () => {
    const providers = [provider('xd', [{ id: 'gpt-main' }])];
    expect(
      pickSessionRuntimeFallback({
        providers,
        current,
        visitedRoutes: ['codex\u0000xd\u0000gpt-main'],
        currentHop: 1,
        maxHops: 2,
      }),
    ).toBeNull();
    expect(
      pickSessionRuntimeFallback({
        providers,
        current,
        visitedRoutes: [],
        currentHop: 2,
        maxHops: 2,
      }),
    ).toBeNull();
  });

  it('persists the route being left so fallback cannot bounce A to B to A', () => {
    const sessionId = 'runtime-no-bounce';
    const next = { ...current, providerId: 'xd' };
    acceptSessionRuntimeMutation({
      sessionId,
      source: 'fallback',
      previousProfile: current,
      profile: next,
      deferred: false,
    });
    const state = getSessionRuntimeControlSnapshot(sessionId);
    expect(state.visitedRoutes).toEqual(
      expect.arrayContaining([
        'codex\u0000openai\u0000gpt-main',
        'codex\u0000xd\u0000gpt-main',
      ]),
    );
    expect(
      pickSessionRuntimeFallback({
        providers: [provider('openai', [{ id: 'gpt-main' }])],
        current: next,
        visitedRoutes: state.visitedRoutes,
        currentHop: state.fallbackHop,
        maxHops: 2,
      }),
    ).toBeNull();
  });

  // Value: recordSessionRuntimeRouteChange tracks route switches with sanitized reasons,
  // preserves prior attribution across axis-only no-ops, projects runtimeLastRouteChange
  // onto session snapshots, and clears on terminal/owner reset.
  // Gap: new attribution state and projection; prior tests did not cover lastRouteChange.
  // Minimal input: route switch, no-op axis check, forced relocation, unsafe reason, clear; tier: unit.
  it('records, sanitizes, projects, and clears lastRouteChange attribution', () => {
    const sessionId = 'runtime-attribution';
    expect(projectSessionRuntimeControl(sessionId, current)).not.toHaveProperty('runtimeLastRouteChange');

    const recorded = recordSessionRuntimeRouteChange(sessionId, {
      at: '2026-11-28T10:00:00.000Z',
      by: 'model-group',
      reason: 'provider_safety_refusal',
      from: { agentKind: 'claude-code', model: 'claude-opus-4-6', providerId: 'anthropic', agentDeviceId: null },
      to: { agentKind: 'codex', model: 'gpt-main', providerId: 'openai', agentDeviceId: 'studio-2' },
    });
    expect(recorded).toEqual({
      at: '2026-11-28T10:00:00.000Z',
      by: 'model-group',
      reason: 'provider_safety_refusal',
      from: { agentKind: 'claude-code', model: 'claude-opus-4-6', providerId: 'anthropic', agentDeviceId: null },
      to: { agentKind: 'codex', model: 'gpt-main', providerId: 'openai', agentDeviceId: 'studio-2' },
    });
    expect(projectSessionRuntimeControl(sessionId, { ...current, agentDeviceId: 'studio-2' })).toMatchObject({
      runtimeLastRouteChange: recorded,
    });

    // Axis-only / identical-endpoint updates must not overwrite previous route attribution.
    expect(recordSessionRuntimeRouteChange(sessionId, {
      by: 'agent',
      reason: 'explicit',
      from: { agentKind: 'codex', model: 'gpt-main', providerId: 'openai', agentDeviceId: 'studio-2' },
      to: { agentKind: 'codex', model: 'gpt-main', providerId: 'openai', agentDeviceId: 'studio-2' },
    })).toBeNull();
    expect(getSessionRuntimeControlSnapshot(sessionId).lastRouteChange).toEqual(recorded);

    // Forced relocation behind a logical share ID records even when logical IDs match, and sanitizes unsafe reasons.
    const forced = recordSessionRuntimeRouteChange(
      sessionId,
      {
        by: 'provider-group',
        reason: 'Bearer sk-secret /Users/private',
        from: { agentKind: 'codex', model: 'gpt-main', providerId: 'openai', agentDeviceId: 'share:1' },
        to: { agentKind: 'codex', model: 'gpt-main', providerId: 'openai', agentDeviceId: 'share:1' },
      },
      { force: true },
    );
    expect(forced).toMatchObject({ by: 'provider-group', reason: null });
    expect(sanitizeRouteChangeReason('quota-rebalance')).toBe('quota-rebalance');
    expect(sanitizeRouteChangeReason('raw error with spaces')).toBeNull();

    // Terminal clear removes attribution cleanly.
    clearSessionRuntimeControlState(sessionId);
    expect(getSessionRuntimeControlSnapshot(sessionId).lastRouteChange).toBeNull();
  });
});
