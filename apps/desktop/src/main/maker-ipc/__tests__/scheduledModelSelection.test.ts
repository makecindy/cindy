import { describe, expect, it, vi } from 'vitest';
import { testModelChoiceStore } from './helpers/modelChoiceStore';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { providerShareGuestPeer, sharedTaskGuestPeer } from '@cindy/device-link';
import type { CatalogModel, ProviderView } from '@cindy/model-providers';
import {
  applyScheduledModelSelection,
  assertScheduledHarnessSupported,
  createScheduledModelScope,
  createScheduledModelSelectionResolver,
  reconcileScheduledModelRouteBeforeBaseline,
  resolveScheduledModelSelection,
  resolveScheduledModelSelectionWithRefresh,
  type ScheduledModelSelection,
  ScheduledModelSelectionBusyError,
} from '../scheduledModelSelection';
import { admitRemotePluginEngineSwitchTarget } from '../pluginEngineSessionAdmission';
import { createDeviceUnresponsiveError } from '../../device-link/responsivenessTracker';

const selection: ScheduledModelSelection = {
  agentKind: 'pi', model: 'test-model', providerId: 'custom', effort: null, fastMode: false,
};

// User regression: an automation must not replace the next manually sent turn's
// model/provider/effort/Fast. Existing selection tests only covered applying the
// automation choice. Unit tier, including restart, failure and late cleanup.
describe('one-run automation model preferences', () => {
  function scopeFixture(
    effort: ScheduledModelSelection['effort'] | '' = 'high',
    fastMode: ScheduledModelSelection['fastMode'] = true,
    agentDeviceId: string | null = null,
  ) {
    const original: ScheduledModelSelection = {
      agentKind: 'codex', model: 'owner-model', providerId: 'owner-provider',
      effort: effort || null, fastMode,
      ...(agentDeviceId !== undefined ? { agentDeviceId } : {}),
    };
    let profile = { ...original, effort };
    let baseline: string | null = null;
    let id = 0;
    const deps = {
      createId: () => `scope-${++id}`,
      read: async () => ({ profile, baseline }),
      write: async (_id: string, value: unknown) => { baseline = value ? JSON.stringify(value) : null; },
      isBusy: vi.fn(() => false),
      apply: vi.fn(async (_id: string, value: ScheduledModelSelection) => {
        const { agentKind, model, providerId, effort, fastMode } = value;
        profile = { agentKind, model, providerId, effort, fastMode,
          ...(value.agentDeviceId !== undefined ? { agentDeviceId: value.agentDeviceId } : {}) };
      }),
    };
    return { original, deps, scope: createScheduledModelScope(deps),
      automate: () => { profile = { ...selection }; },
      state: () => ({ profile, baseline }),
      choose: () => { baseline = null; profile = { ...original, model: 'new-owner-model' }; },
    };
  }
  it('stops scope creation when a permanent save wins the baseline compare-and-set', async () => {
    const h = scopeFixture();
    const scope = createScheduledModelScope({ ...h.deps, write: async () => false });
    await expect(scope.begin('task')).rejects.toThrow('changed');
    expect(h.deps.apply).not.toHaveBeenCalled();
  });
  it('stops restoration when a permanent save wins before cleanup', async () => {
    const h = scopeFixture();
    await h.scope.begin('task');
    const scope = createScheduledModelScope({ ...h.deps, write: async () => false });
    await expect(scope.restore('task')).rejects.toThrow('changed');
    expect(h.state().baseline).not.toBeNull();
  });
  // Unit regression: uncertainty must not invoke the recovery for a removed model
  // and discard the owner's saved choice. Exercise real resolution through restore.
  it.each(['owner-provider', null])('keeps the saved baseline with source %s when its catalog cannot be confirmed', async providerId => {
    const h = scopeFixture();
    await h.deps.apply('task', { ...h.original, providerId });
    await h.scope.begin('task');
    h.automate();
    const before = h.state();
    const recoverUnavailableBaseline = vi.fn(async () => true);
    const scope = createScheduledModelScope({ ...h.deps, recoverUnavailableBaseline,
      apply: async (_id, saved) => resolveScheduledModelSelection(saved, [{
        ...provider('owner-provider'), agents: ['codex'],
        routing: { codex: { upstream: 'https://example.test', authStrategy: 'oauth-passthrough' } },
        subscriptionReadUnavailable: true, models: { codex: [] },
      }]),
    });
    await expect(scope.restore('task')).rejects.toThrow('MODEL_CATALOG_UNCONFIRMED');
    expect(h.state()).toEqual(before);
    expect(recoverUnavailableBaseline).not.toHaveBeenCalled();
  });
  it.each(['same-process', 'restart'])('restores all owner settings after %s', async (mode) => {
    const h = scopeFixture();
    await h.scope.begin('task');
    h.automate();
    const scope = mode === 'restart' ? createScheduledModelScope(h.deps) : h.scope;
    await scope.restore('task');
    expect(h.state()).toEqual({ profile: h.original, baseline: null });
  });
  // Regression (unit): a deferred smart-route or persisted remote manual choice supersedes
  // the pre-schedule baseline. Restoring the obsolete baseline first can fail on a limited
  // account before the send transaction applies the user's newer choice.
  it.each([
    {
      label: 'deferred smart route',
      pendingModelChoice: JSON.stringify({
        schema: 1,
        revision: 'rev-route',
        kind: 'route',
        selection: { type: 'route', id: 'route-1' },
        options: { effort: 'high', taskEffort: true },
      }),
      skipsRestore: true,
    },
    {
      label: 'persisted remote manual choice',
      pendingModelChoice: JSON.stringify({
        schema: 1,
        revision: 'rev-manual',
        kind: 'manual',
        intent: {
          targetAgentKind: 'codex',
          model: 'gpt-6.2-astra',
          providerId: 'openai',
          targetAgentDeviceId: 'peer-1',
        },
      }),
      skipsRestore: true,
    },
    {
      label: 'malformed pending choice',
      pendingModelChoice: '{not-valid',
      skipsRestore: false,
    },
  ])('restore with $label: skipsRestore=$skipsRestore', async ({ pendingModelChoice, skipsRestore }) => {
    const h = scopeFixture();
    await h.scope.begin('task');
    h.automate();
    const savedBefore = h.state();
    const scope = createScheduledModelScope({
      ...h.deps,
      read: async () => ({ ...await h.deps.read(), pendingModelChoice }),
    });
    await scope.restore('task');
    if (skipsRestore) {
      expect(h.deps.apply).not.toHaveBeenCalled();
      expect(h.state()).toEqual(savedBefore);
    } else {
      expect(h.deps.apply).toHaveBeenCalledTimes(1);
      expect(h.state()).toEqual({ profile: h.original, baseline: null });
    }
  });
  // Unit: location is part of the durable restore record, including explicit local null.
  it.each([null, 'shared:owner'])('restores the original Agent location %j after restart', async (device) => {
    const h = scopeFixture('high', false, device);
    const scopeId = await h.scope.begin('task');
    h.automate();
    await createScheduledModelScope(h.deps).restore('task', scopeId);
    expect(h.state()).toEqual({ profile: h.original, baseline: null });
  });
  // Merge regression, unit: old baselines have no location. A repeated automation
  // must capture that missing axis before moving the task, preserving the old model.
  it.each([
    { device: null, prepare: false }, { device: 'shared:owner', prepare: false },
    { device: 'shared:owner', prepare: true },
  ])('upgrades a legacy baseline before a location change: %j', async ({ device, prepare }) => {
    const h = scopeFixture('high', false, device);
    const { agentDeviceId: _location, ...legacy } = h.original;
    await h.deps.write('task', { ...legacy, scopeId: 'legacy-scope' });
    if (prepare) await h.deps.write('task', { ...legacy, scopeId: 'legacy-scope', pendingBotProfileVersion: 2 });
    // Both the profile revision and the existing baseline must match for an
    // upgrade, including a baseline returned by permanent-choice preparation.
    const scope = createScheduledModelScope({ ...h.deps,
      read: async () => ({ ...await h.deps.read(), profileRevision: 'A' }),
      prepareBaseline: prepare ? async () => {
        await h.deps.write('task', { ...legacy, scopeId: 'legacy-scope' });
      } : undefined,
      write: async (id, baseline, revision, expectedBaseline) => {
        if (baseline && (revision !== 'A' || expectedBaseline !== h.state().baseline)) return false;
        await h.deps.write(id, baseline);
        return true;
      },
    });
    expect(await scope.begin('task')).toBe('legacy-scope');
    h.automate();
    await createScheduledModelScope(h.deps).restore('task', 'legacy-scope');
    expect(h.state()).toEqual({ profile: h.original, baseline: null });
  });
  // Merge regression, unit: a profile save can invalidate a legacy location
  // upgrade after its read. A rejected durable write must stop the automation
  // before it moves the task; earlier coverage only exercised successful writes.
  it('retries a legacy location upgrade when the profile changes before writing', async () => {
    const h = scopeFixture('high', false, 'shared:owner');
    const { agentDeviceId: _location, ...legacy } = h.original;
    await h.deps.write('task', { ...legacy, scopeId: 'legacy-scope' });
    const saved = h.state().baseline;
    const scope = createScheduledModelScope({ ...h.deps,
      read: async () => ({ ...await h.deps.read(), profileRevision: 'A' }),
      write: async () => false,
    });
    await expect(scope.begin('task')).rejects.toThrow(ScheduledModelSelectionBusyError);
    expect(h.state()).toEqual({ profile: h.original, baseline: saved });
  });
  // #6895 unit regression: preparing a newly saved route may defer/fail. The
  // stale session row must not become durable recovery state in that case.
  it('does not capture an old baseline when preparing the saved choice fails', async () => {
    const h = scopeFixture();
    const prepareBaseline = vi.fn(async () => { throw new ScheduledModelSelectionBusyError('waiting'); });
    const scope = createScheduledModelScope({ ...h.deps, prepareBaseline });
    await expect(scope.begin('task')).rejects.toThrow(ScheduledModelSelectionBusyError);
    expect(h.state().baseline).toBeNull();
    await h.scope.begin('task');
    // Existing scopes preserve the owner's original choice without switching
    // away from the automation just to capture it again.
    expect(await scope.begin('task')).toBe('scope-1');
    expect(prepareBaseline).toHaveBeenCalledTimes(1);
  });
  // #9642, PR #9680: unit coverage through begin/restore. Earlier preparation
  // cases only injected errors; idle pending switches could still fail hard.
  // Change both model and source to catch capturing the pre-switch profile.
  it('captures and restores the applied pending route instead of the old model and source', async () => {
    const h = scopeFixture();
    const switched = { ...h.original, agentKind: 'pi' as const,
      model: 'switched-owner-model', providerId: 'switched-owner-source' };
    let pending = true;
    let finishSwitch!: () => void;
    const switching = new Promise<void>((resolve) => { finishSwitch = resolve; });
    const applyPendingSwitch = vi.fn(async () => {
      await switching;
      await h.deps.apply('task', switched);
      pending = false;
      return 'applied' as const;
    });
    const scope = createScheduledModelScope({ ...h.deps,
      prepareBaseline: () => reconcileScheduledModelRouteBeforeBaseline({
        reconcile: async () => {}, hasPendingRoute: () => pending,
        hasPendingSwitch: () => pending, isIdle: () => true, applyPendingSwitch,
      }),
    });
    const beginning = scope.begin('task');
    await vi.waitFor(() => expect(applyPendingSwitch).toHaveBeenCalledOnce());
    expect(h.state().baseline).toBeNull();
    finishSwitch();
    const scopeId = await beginning;
    expect(JSON.parse(h.state().baseline!)).toEqual({ ...switched, scopeId });
    h.automate();
    await scope.restore('task', scopeId);
    expect(h.state()).toEqual({ profile: switched, baseline: null });
  });
  it.each([
    { idle: false, pendingSwitch: true, label: 'busy switch' },
    { idle: true, pendingSwitch: true, label: 'unsettled switch' },
    { idle: true, pendingSwitch: false, label: 'pending runtime mutation' },
  ])('defers $label without capturing the old baseline', async ({ idle, pendingSwitch }) => {
    const h = scopeFixture();
    const applyPendingSwitch = vi.fn(async () => 'staged' as const);
    const scope = createScheduledModelScope({ ...h.deps,
      prepareBaseline: () => reconcileScheduledModelRouteBeforeBaseline({
        reconcile: async () => {}, hasPendingRoute: () => true,
        hasPendingSwitch: () => pendingSwitch, isIdle: () => idle, applyPendingSwitch,
      }),
    });
    await expect(scope.begin('task')).rejects.toBeInstanceOf(ScheduledModelSelectionBusyError);
    expect(h.state().baseline).toBeNull();
    expect(applyPendingSwitch).toHaveBeenCalledTimes(idle && pendingSwitch ? 1 : 0);
  });
  it('captures the reconciled route without reapplying a switch that already settled', async () => {
    const h = scopeFixture();
    const switched = { ...h.original, model: 'reconciled-model', providerId: 'reconciled-source' };
    let pending = true;
    const applyPendingSwitch = vi.fn(async () => 'applied' as const);
    const scope = createScheduledModelScope({ ...h.deps,
      prepareBaseline: () => reconcileScheduledModelRouteBeforeBaseline({
        reconcile: async () => { await h.deps.apply('task', switched); pending = false; },
        hasPendingRoute: () => pending, hasPendingSwitch: () => pending,
        isIdle: () => true, applyPendingSwitch,
      }),
    });
    const scopeId = await scope.begin('task');
    expect(JSON.parse(h.state().baseline!)).toEqual({ ...switched, scopeId });
    expect(applyPendingSwitch).not.toHaveBeenCalled();
  });
  it('preserves an actual switch failure instead of classifying every error as busy', async () => {
    const h = scopeFixture();
    const failure = new Error('route unavailable');
    const scope = createScheduledModelScope({ ...h.deps,
      prepareBaseline: () => reconcileScheduledModelRouteBeforeBaseline({
        reconcile: async () => {}, hasPendingRoute: () => true,
        hasPendingSwitch: () => true, isIdle: () => true,
        applyPendingSwitch: async () => { throw failure; },
      }),
    });
    await expect(scope.begin('task')).rejects.toBe(failure);
    expect(h.state().baseline).toBeNull();
  });
  // #6895 unit regression: a lane outside the save's lock snapshot can see
  // Profile B after preparation applied A. Do not stamp A with B's revision.
  it('retries capture when the profile changes during route preparation', async () => {
    const h = scopeFixture();
    let profileRevision = 'A';
    const write = vi.fn(h.deps.write);
    const scope = createScheduledModelScope({ ...h.deps, write,
      read: async () => ({ ...await h.deps.read(), profileRevision }),
      prepareBaseline: async () => { profileRevision = 'B'; },
    });
    await expect(scope.begin('task')).rejects.toThrow(ScheduledModelSelectionBusyError);
    expect(write).not.toHaveBeenCalled();
    expect(h.state().baseline).toBeNull();
  });
  // Main's prepare hook and #6759's durable pending marker must agree before
  // a new automation captures its restore. Failure/owner change must retain it.
  it.each(['failed', 'unaccepted', 'owner-changed'] as const)('retains a pending permanent choice when preparation is %s', async (mode) => {
    const h = scopeFixture();
    await h.deps.write('task', { ...h.original, scopeId: 'pending', pendingBotProfileVersion: 2 });
    const before = h.state().baseline;
    let owner = 'a';
    const write = vi.fn(h.deps.write);
    const scope = createScheduledModelScope({ ...h.deps, write, ownerEpoch: () => owner,
      prepareBaseline: async () => {
        if (mode === 'failed') throw new Error('offline');
        if (mode === 'owner-changed') owner = 'b';
      },
    });
    await expect(scope.begin('task')).rejects.toThrow();
    expect(write).not.toHaveBeenCalled();
    expect(h.state().baseline).toBe(before);
  });
  // PR #6559 + #6579 integration: the persisted scope must restore an
  // Ultrafast owner after automation/restart. Existing cases used booleans;
  // minimal failure is baseline JSON with fastMode='ultrafast'. Unit tier.
  it('restores an Ultrafast owner after automation and restart', async () => {
    const h = scopeFixture('high', 'ultrafast');
    const scopeId = await h.scope.begin('task');
    h.automate();
    const restarted = createScheduledModelScope(h.deps);
    expect(await restarted.begin('task')).toBe(scopeId);
    await restarted.restore('task', scopeId);
    expect(h.state()).toEqual({ profile: h.original, baseline: null });
  });
  // PR #6579 P1: prior coverage only saved valid effort tiers. The scope must
  // restore a no-effort owner after automation, including persisted legacy ''.
  // Unit tier: exercise begin/restore with the raw session sentinel and reload.
  it.each(['new-save', 'legacy-restart'])('restores a no-effort owner after %s', async (mode) => {
    const h = scopeFixture('');
    const scopeId = await h.scope.begin('task');
    expect(JSON.parse(h.state().baseline!).effort).toBeNull();
    if (mode === 'legacy-restart') {
      await h.deps.write('task', { ...h.original, effort: '', scopeId });
    }
    h.automate();
    const scope = mode === 'legacy-restart' ? createScheduledModelScope(h.deps) : h.scope;
    // Queue preparation must retain the original owner even for legacy records.
    expect(await scope.begin('task')).toBe(scopeId);
    await scope.restore('task', scopeId);
    expect(h.state()).toEqual({ profile: h.original, baseline: null });
  });
  it('retains the owner selection through a busy turn and a failed restore', async () => {
    const h = scopeFixture();
    await h.scope.begin('task');
    h.automate();
    h.deps.isBusy.mockReturnValue(true);
    await h.scope.restore('task');
    expect(h.state().profile).toEqual(selection);
    expect(h.deps.apply).not.toHaveBeenCalled();
    h.deps.isBusy.mockReturnValue(false);
    h.deps.apply.mockRejectedValueOnce(new Error('offline'));
    await expect(h.scope.restore('task')).rejects.toThrow('offline');
    expect(JSON.parse(h.state().baseline!).model).toBe('owner-model');
    await h.scope.restore('task');
    expect(h.state().profile).toEqual(h.original);
  });
  it('does not replace the saved owner choice when queue preparation enters the same run again', async () => {
    const h = scopeFixture();
    const id = await h.scope.begin('task');
    h.automate();
    expect(await h.scope.begin('task')).toBe(id);
    await h.scope.restore('task');
    expect(h.state().profile).toEqual(h.original);
  });
  it('never lets late cleanup overwrite a newer explicit choice or another run', async () => {
    const h = scopeFixture();
    const old = await h.scope.begin('task');
    h.automate();
    h.choose();
    await h.scope.restore('task', old);
    expect(h.state().profile.model).toBe('new-owner-model');
    const current = await h.scope.begin('task');
    h.automate();
    await h.scope.restore('task', old);
    expect(h.state().profile).toEqual(selection);
    await h.scope.restore('task', current);
    expect(h.state().profile.model).toBe('new-owner-model');
  });
});
function fixture(agentKind: ScheduledModelSelection['agentKind'] = 'codex') {
  return {
    getTarget: vi.fn(async () => ({ agentKind, status: 'active' })),
    isBusy: vi.fn(() => false),
    resolveSelection: vi.fn(async (selection: ScheduledModelSelection) => selection),
    switchHarness: vi.fn(async (_selection: ScheduledModelSelection): Promise<{ engineReady: boolean; retryPending?: boolean; bootstrapError?: string }> => ({ engineReady: true })),
    applyModel: vi.fn(async (_selection: ScheduledModelSelection) => {}),
  };
}

describe('saved automation model selection at dispatch', () => {
  // Unit: same-Harness source changes previously skipped history handoff. Exercise
  // both directions plus legacy inheritance through the real selection entry point.
  it.each([
    { current: null, chosen: 'shared:owner', expected: 'shared:owner', switches: true },
    { current: 'shared:owner', chosen: null, expected: null, switches: true },
    { current: 'shared:owner', chosen: undefined, expected: 'shared:owner', switches: false },
  ])('applies the selected Agent location: %j', async ({ current, chosen, expected, switches }) => {
    const deps = { ...fixture('pi'), getTarget: async () => ({
      agentKind: 'pi' as const, status: 'active', agentDeviceId: current,
    }) };
    const resolved = await applyScheduledModelSelection({ ...selection, agentDeviceId: chosen }, deps);
    expect(resolved.agentDeviceId).toBe(expected);
    expect(deps.switchHarness).toHaveBeenCalledTimes(switches ? 1 : 0);
    expect(deps.applyModel).toHaveBeenCalledWith(expect.objectContaining({ agentDeviceId: expected }));
  });

  it('keeps the current task intact when the shared route is unavailable', async () => {
    const deps = fixture('pi');
    deps.resolveSelection.mockRejectedValueOnce(new Error('shared provider offline'));
    await expect(applyScheduledModelSelection({ ...selection, agentDeviceId: 'shared:owner' }, deps))
      .rejects.toThrow('offline');
    expect(deps.switchHarness).not.toHaveBeenCalled();
    expect(deps.applyModel).not.toHaveBeenCalled();
  });
  // PR #6830 Greptile P1, unit: the authorized remote catalog can retain a
  // connected but suspended provider. Earlier cases only simulated read failures.
  // The real apply/resolve entries must reject before switching or applying a
  // model, without falling back to another provider offering the same model.
  it.each([null, 'office-pc'])('rejects a suspended remote source before applying to a task at %j', async (current) => {
    const selected = { ...provider('custom'), remoteInvocationEnabled: true, suspended: true };
    const providers = [selected, { ...provider('other'), remoteInvocationEnabled: true }];
    const choice = { ...selection, agentDeviceId: 'office-pc', effort: 'high' as const };
    const deps = { ...fixture('pi'),
      getTarget: async () => ({ agentKind: 'pi' as const, status: 'active', agentDeviceId: current }),
      resolveSelection: async (value: ScheduledModelSelection) => resolveScheduledModelSelection(value, providers),
    };
    await expect(applyScheduledModelSelection(choice, deps)).rejects.toThrow('MODEL_SELECTION_UNAVAILABLE');
    expect(deps.switchHarness).not.toHaveBeenCalled();
    expect(deps.applyModel).not.toHaveBeenCalled();

    selected.suspended = false;
    await expect(applyScheduledModelSelection(choice, deps)).resolves.toMatchObject(choice);
    expect(deps.applyModel).toHaveBeenCalledWith(expect.objectContaining(choice));
  });
  // PR #6830 admission regression, unit: the old remote reader rejected model
  // restrictions and unsupported engines even when the model remained in the
  // catalog. Existing cases only covered provider-level failures. Inherit the
  // target's remote location to exercise the real apply/resolve boundary.
  it.each([
    { model: { disabled: true } },
    { model: { status: 'retired' as const } },
    { model: { mode: 'image_generation' } },
    { model: { availability: 'requires_payment' as const } },
    { model: {}, agents: [] },
  ])('rejects an inadmissible remote model without changing the target: %j', async ({ model, agents }) => {
    const selected = provider('custom', model);
    if (agents) selected.agents = agents;
    const deps = { ...fixture('pi'),
      getTarget: async () => ({ agentKind: 'pi' as const, status: 'active', agentDeviceId: 'office-pc' }),
      resolveSelection: async (value: ScheduledModelSelection) =>
        resolveScheduledModelSelection(value, [selected, provider('other')]),
    };
    await expect(applyScheduledModelSelection(selection, deps)).rejects.toThrow(
      model.availability === 'requires_payment' ? 'INVALID_PARAMS' : 'MODEL_SELECTION_UNAVAILABLE');
    expect(deps.switchHarness).not.toHaveBeenCalled();
    expect(deps.applyModel).not.toHaveBeenCalled();
  });
  it('hands history to the target Harness before applying the complete model configuration', async () => {
    const deps = fixture();
    await applyScheduledModelSelection(selection, deps);
    expect(deps.switchHarness).toHaveBeenCalledWith(selection);
    expect(deps.applyModel).toHaveBeenCalledWith(selection);
    expect(deps.switchHarness.mock.invocationCallOrder[0]).toBeLessThan(deps.applyModel.mock.invocationCallOrder[0]);
  });
  it('uses the ordinary model path without a handoff for the same Harness', async () => {
    const deps = fixture('pi');
    await applyScheduledModelSelection(selection, deps);
    expect(deps.switchHarness).not.toHaveBeenCalled();
    expect(deps.applyModel).toHaveBeenCalledWith(selection);
  });
  it('defers busy work without changing or staging either configuration', async () => {
    const deps = fixture();
    deps.isBusy.mockReturnValue(true);
    await expect(applyScheduledModelSelection(selection, deps)).rejects.toBeInstanceOf(ScheduledModelSelectionBusyError);
    expect(deps.switchHarness).not.toHaveBeenCalled();
    expect(deps.applyModel).not.toHaveBeenCalled();
  });
  // PR #6832: recovery must not depend on a dead target's catalog. The previous
  // fixture only resolved successfully, hiding offline/revoked-share failures.
  // Unit tier: unresolved saved preferences reach the runner without remote I/O.
  it.each(['missing', 'archived', 'deleted'])('preserves the saved choice for %s recovery without resolving the old catalog', async (status) => {
    const deps = fixture();
    deps.getTarget.mockResolvedValue(status === 'missing' ? null as never : { agentKind: 'codex', status });
    deps.resolveSelection.mockRejectedValue(new Error('old target offline or share revoked'));
    await expect(applyScheduledModelSelection(selection, deps)).resolves.toEqual(selection);
    expect(deps.resolveSelection).not.toHaveBeenCalled();
    expect(deps.switchHarness).not.toHaveBeenCalled();
    expect(deps.applyModel).not.toHaveBeenCalled();
  });
  it('does not apply a model to a Harness that failed to become ready', async () => {
    const deps = fixture();
    deps.switchHarness.mockResolvedValue({ engineReady: false });
    await expect(applyScheduledModelSelection(selection, deps)).rejects.toThrow('did not become ready');
    expect(deps.applyModel).not.toHaveBeenCalled();
  });

  // 测试价值：定时任务跨 Harness 切换时若新引擎启动失败并带 bootstrapError，必须透传根因而非掩盖为 HARNESS_SWITCH_NOT_READY；
  // retryPending 时保留 HARNESS_SWITCH_NOT_READY 恢复语义。生产入口 applyScheduledModelSelection；tier: unit。
  it('surfaces the harness bootstrap failure instead of masking it as HARNESS_SWITCH_NOT_READY', async () => {
    const deps = fixture();
    deps.switchHarness.mockResolvedValueOnce({
      engineReady: false,
      bootstrapError: 'No subscription account is available',
    });
    await expect(applyScheduledModelSelection(selection, deps))
      .rejects.toThrow('No subscription account is available');
    expect(deps.applyModel).not.toHaveBeenCalled();

    deps.switchHarness.mockResolvedValueOnce({
      engineReady: false,
      retryPending: true,
      bootstrapError: 'No subscription account is available',
    });
    await expect(applyScheduledModelSelection(selection, deps))
      .rejects.toMatchObject({ code: 'HARNESS_SWITCH_NOT_READY' });
    expect(deps.applyModel).not.toHaveBeenCalled();
  });

  it('resolves omitted effort before either the Harness switch or model application', async () => {
    const deps = fixture();
    deps.resolveSelection.mockImplementation(async (choice) => resolveScheduledModelSelection(choice, [provider('custom')]));
    await applyScheduledModelSelection(selection, deps);
    const expected = { ...selection, effort: 'medium' };
    expect(deps.switchHarness).toHaveBeenCalledWith(expected);
    expect(deps.applyModel).toHaveBeenCalledWith(expected);
    expect(deps.resolveSelection.mock.invocationCallOrder[0]).toBeLessThan(deps.switchHarness.mock.invocationCallOrder[0]);
  });

  it('leaves the target untouched when the saved provider is unavailable', async () => {
    const deps = fixture();
    deps.resolveSelection.mockImplementation(async (choice) => resolveScheduledModelSelection(choice, [provider('other')]));
    await expect(applyScheduledModelSelection(selection, deps)).rejects.toThrow('unavailable');
    expect(deps.switchHarness).not.toHaveBeenCalled();
    expect(deps.applyModel).not.toHaveBeenCalled();
  });
  it('clears stale Fast before switching Harness or applying the saved selection', async () => {
    const deps = fixture();
    deps.resolveSelection.mockImplementation(async (choice) => resolveScheduledModelSelection(choice, [provider('custom')]));
    const expected = { ...selection, effort: 'medium', fastMode: false };
    await expect(applyScheduledModelSelection({ ...selection, providerId: null, fastMode: true }, deps))
      .resolves.toEqual(expected);
    expect(deps.switchHarness).toHaveBeenCalledWith(expected);
    expect(deps.applyModel).toHaveBeenCalledWith(expected);
  });
  it('rejects an unsupported bound Harness before route preparation or runtime mutation', async () => {
    const deps = { ...fixture(), getTarget: vi.fn(async () => ({
      agentKind: 'codex' as const, status: 'active', remoteHostId: 'ssh-host',
    })) };
    await expect(applyScheduledModelSelection(selection, deps)).rejects.toThrow('current Harness');
    expect(deps.resolveSelection).not.toHaveBeenCalled();
    expect(deps.switchHarness).not.toHaveBeenCalled();
    expect(deps.applyModel).not.toHaveBeenCalled();
  });
});

function provider(id: string, model: Partial<CatalogModel> = {}): ProviderView {
  return {
    id, name: id, source: 'user', connected: true, agents: ['pi'],
    auth: { method: 'none' }, routing: { pi: {} },
    models: { pi: [{ id: 'test-model', name: 'Test model', contextWindow: 128_000,
      efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', ...model }] },
  } as ProviderView;
}

describe('saved effort uses the selected provider and Harness catalog copy', () => {
  // PR #9900, unit: upgrading a saved source adds a display-only alias marker.
  // Previous dispatch coverage had no aliases; the original source must still resolve.
  it('preserves an explicitly saved imported connection at dispatch', () => {
    const imported = { ...provider('custom'), subscriptionPoolAlias: true as const };
    expect(resolveScheduledModelSelection(selection, [provider('openai'), imported]))
      .toMatchObject({ providerId: 'custom', model: 'test-model' });
  });
  // Main now applies new-route admission to both local and remote restores.
  it('rejects a disabled local model during scheduled resolution', () => {
    expect(() => resolveScheduledModelSelection({ ...selection, agentDeviceId: null, effort: 'high' }, [
      provider('custom', { disabled: true }),
    ])).toThrow('MODEL_SELECTION_UNAVAILABLE');
  });
  it.each([null, 'ultra'] as const)('fills or reconciles %s to the route default', (effort) => {
    const selected = provider('custom', { efforts: ['low', 'high'], defaultEffort: 'high' });
    const other = provider('other', { efforts: ['low'], defaultEffort: 'low' });
    selected.models.codex = [{ ...selected.models.pi![0]!, efforts: ['medium'], defaultEffort: 'medium' }];
    expect(resolveScheduledModelSelection({ ...selection, effort }, [other, selected]))
      .toMatchObject({ agentKind: 'pi', providerId: 'custom', effort: 'high' });
  });
  it('preserves a supported explicit tier rather than replacing it with the default', () => {
    expect(resolveScheduledModelSelection({ ...selection, effort: 'low' }, [provider('custom')]).effort).toBe('low');
  });
  it('materializes the default provider before resolving its effort', () => {
    expect(resolveScheduledModelSelection({ ...selection, providerId: null }, [provider('custom')]))
      .toMatchObject({ providerId: 'custom', effort: 'medium' });
  });
  it('clears stale effort for a model with no adjustable tiers', () => {
    expect(resolveScheduledModelSelection({ ...selection, effort: 'high' }, [
      provider('custom', { efforts: [], defaultEffort: undefined }),
    ]).effort).toBeNull();
  });
  it.each([true, false, undefined])('uses only the selected route Fast capability (%s)', (supportsFastMode) => {
    const selected = provider('custom', { supportsFastMode });
    selected.models.codex = [{ ...selected.models.pi![0]!, supportsFastMode: true }];
    const providers = [provider('other', { supportsFastMode: true }), selected];
    expect(resolveScheduledModelSelection({ ...selection, fastMode: true }, providers).fastMode)
      .toBe(supportsFastMode === true);
    expect(resolveScheduledModelSelection(selection, providers).fastMode).toBe(false);
  });
});

describe('bound target Harness capability', () => {
  it.each([{ remoteHostId: 'ssh-host' }, { remoteHostId: 'ssh-host', orcaRole: 'lead' }])(
    'rejects cross-Harness overrides on %j while preserving same-Harness and follow modes', (restriction) => {
      const target = { agentKind: 'codex' as const, status: 'active', ...restriction };
      expect(() => assertScheduledHarnessSupported(target, 'pi')).toThrow('current Harness');
      expect(() => assertScheduledHarnessSupported(target, 'codex', 'shared:owner')).toThrow('current Harness');
      expect(() => assertScheduledHarnessSupported(target, 'codex', null)).not.toThrow();
      expect(() => assertScheduledHarnessSupported(target, 'codex')).not.toThrow();
      expect(() => assertScheduledHarnessSupported(target, undefined)).not.toThrow();
    },
  );
  // Regression: ordinary Orca switching supports all three Harnesses, but the
  // scheduled guard blocked both the override and the next manual send's restore.
  // Merge regression, unit: also move the Agent with/without an engine change.
  // Prior tests covered only Harness changes and could miss a location-only veto.
  // The real scope/selection entries must restore both persisted axes after reload.
  it.each([
    { orcaRole: 'lead', agentKind: 'pi' as const },
    { orcaRole: 'worker', agentKind: 'pi' as const },
    { orcaRole: 'lead', agentKind: 'codex' as const },
    { orcaRole: 'worker', agentKind: 'codex' as const },
  ])('applies and restores a $agentKind override for an Orca $orcaRole across locations', async ({ orcaRole, agentKind }) => {
    let profile: ScheduledModelSelection = { ...selection, agentKind: 'codex', agentDeviceId: null, model: 'owner-model' };
    const override: ScheduledModelSelection = { ...selection, agentKind, agentDeviceId: 'shared:automation' };
    const original = { ...profile };
    let baseline: string | null = null;
    const apply = async (_id: string, choice: ScheduledModelSelection) => {
      await applyScheduledModelSelection(choice, {
        getTarget: async () => ({ agentKind: profile.agentKind, agentDeviceId: profile.agentDeviceId, status: 'active', orcaRole }),
        isBusy: () => false,
        resolveSelection: async (value) => value,
        switchHarness: async (value) => { profile = { ...profile, agentKind: value.agentKind, agentDeviceId: value.agentDeviceId }; return { engineReady: true }; },
        applyModel: async (value) => { profile = { ...value }; },
      });
    };
    const deps = {
      createId: () => 'scope', isBusy: () => false,
      read: async () => ({ profile, baseline }),
      write: async (_id: string, value: unknown) => { baseline = value ? JSON.stringify(value) : null; },
      apply,
    };
    expect(() => assertScheduledHarnessSupported({ agentKind: 'codex', status: 'active', orcaRole }, 'pi')).not.toThrow();
    await createScheduledModelScope(deps).begin('task');
    await apply('task', override);
    expect(profile).toEqual(override);
    await createScheduledModelScope(deps).restore('task');
    expect(profile).toMatchObject(original);
    expect(baseline).toBeNull();
  });
  it('preserves ordinary local cross-Harness selection and archived-target recovery', () => {
    expect(() => assertScheduledHarnessSupported({ agentKind: 'codex', status: 'active' }, 'pi')).not.toThrow();
    expect(() => assertScheduledHarnessSupported({ agentKind: 'codex', status: 'archived', remoteHostId: 'ssh-host' }, 'pi')).not.toThrow();
    expect(() => assertScheduledHarnessSupported(null, 'pi')).not.toThrow();
  });
});

// #6745: invoke the same production resolver wired into register.ts with the
// real persisted-scope lifecycle; only catalog, storage and engine I/O are fakes.
const remoteChoice: ScheduledModelSelection = {
  agentKind: 'codex', model: 'test-model', providerId: 'openai-shared', effort: 'high', fastMode: false,
};
function remoteCatalog(id: string): ProviderView[] {
  return [{ id, connected: true, agents: ['codex'], routing: { codex: {} }, source: 'user', models: { codex: [{
    id: 'test-model', efforts: ['low', 'high'], defaultEffort: 'low', supportsFastMode: false,
  }] } }] as ProviderView[];
}
function remoteFixture(device: string | null = 'share:test', status = 'active') {
  let current = { ...remoteChoice, agentDeviceId: device };
  let baseline: string | null = JSON.stringify({ ...remoteChoice, scopeId: 'old-run' });
  const local = remoteCatalog('openai');
  const remote = vi.fn(async () => remoteCatalog('openai-shared'));
  const guard = vi.fn(async (_agent: string, _model: string, providerId: string | null) => {
    if (!local.some(p => p.id === providerId)) throw new Error('provider unavailable on this computer');
    return undefined;
  });
  const switchHarness = vi.fn(async () => ({ engineReady: true }));
  const applyModel = vi.fn(async (route: ScheduledModelSelection) => {
    current = { ...current, ...route };
  });
  const apply = async (_id: string, selection: ScheduledModelSelection) => applyScheduledModelSelection(selection, {
    getTarget: async () => status === 'missing' ? null : ({ ...current, status }),
    isBusy: () => false,
    resolveSelection: createScheduledModelSelectionResolver({
      readRemoteProviders: remote,
      readSshCodexProviders: async () => { throw new Error('non-SSH tasks must not read the SSH catalog'); },
      resolveLocalSelection: async route => {
        await guard(route.agentKind, route.model, route.providerId);
        return resolveScheduledModelSelection(route, local);
      },
    }),
    switchHarness, applyModel,
  });
  const deps = {
    read: async () => ({ profile: current, baseline }),
    write: async (_id: string, value: unknown) => { baseline = value ? JSON.stringify(value) : null; },
    isBusy: () => false, createId: () => 'new-run',
    apply: async (id: string, profile: ScheduledModelSelection) => { await apply(id, profile); },
  };
  return { deps, apply, remote, guard, switchHarness, applyModel, scope: createScheduledModelScope(deps),
    state: () => ({ current, baseline }), save: (value: unknown) => { baseline = JSON.stringify(value); } };
}

describe('automation restore uses the execution computer', () => {
  // Merge regression, unit: the shared resolver previously only inspected the
  // bound task. Explicit location changes must validate the destination catalog.
  it.each([
    { current: null, chosen: 'share:test', providerId: 'openai-shared' },
    { current: 'share:test', chosen: null, providerId: 'openai' },
  ])('resolves an explicit destination instead of the current task location: %j', async ({ current, chosen, providerId }) => {
    const h = remoteFixture(current);
    const choice = { ...remoteChoice, agentDeviceId: chosen, providerId };
    await h.apply('task', choice);
    expect(h.state().current).toMatchObject(choice);
    expect(h.switchHarness).toHaveBeenCalledWith(choice);
    if (chosen) {
      expect(h.remote).toHaveBeenCalledWith(chosen, 'codex', 'test-model', providerId);
      expect(h.guard).not.toHaveBeenCalled();
    } else {
      expect(h.guard).toHaveBeenCalledWith('codex', 'test-model', providerId);
      expect(h.remote).not.toHaveBeenCalled();
    }
  });
  it.each(['share:test', 'other-device'])('restores a legacy baseline on %s after restart', async device => {
    const h = remoteFixture(device);
    await createScheduledModelScope(h.deps).restore('task');
    expect(h.remote).toHaveBeenCalledWith(device, 'codex', 'test-model', 'openai-shared');
    expect(h.guard).not.toHaveBeenCalled();
    expect(h.applyModel).toHaveBeenCalledOnce();
    expect(h.state().baseline).toBeNull();
    expect(h.state().current).toMatchObject(remoteChoice);
  });
  it('validates an automation choice on the same remote execution computer', async () => {
    const h = remoteFixture();
    await h.apply('task', remoteChoice);
    expect(h.remote).toHaveBeenCalledWith('share:test', 'codex', 'test-model', 'openai-shared');
    expect(h.guard).not.toHaveBeenCalled();
    expect(h.switchHarness).not.toHaveBeenCalled();
    expect(h.state().current.agentDeviceId).toBe('share:test');
  });
  it('keeps ordinary local-provider validation for a local task', async () => {
    const h = remoteFixture(null);
    h.save({ ...remoteChoice, providerId: 'openai', scopeId: 'old-run' });
    await h.scope.restore('task');
    expect(h.guard).toHaveBeenCalledWith('codex', 'test-model', 'openai');
    expect(h.remote).not.toHaveBeenCalled();
    expect(h.state().current.providerId).toBe('openai');
    expect(h.state().baseline).toBeNull();
  });
  it('does not substitute a local provider when the remote catalog no longer contains the source', async () => {
    const h = remoteFixture();
    h.remote.mockResolvedValueOnce(remoteCatalog('another-source'));
    await expect(h.scope.restore('task')).rejects.toThrow('unavailable');
    expect(h.applyModel).not.toHaveBeenCalled();
    expect(h.guard).not.toHaveBeenCalled();
    expect(h.state().baseline).not.toBeNull();
  });
  it('preserves the standard admission exception for a custom user-owned model group', async () => {
    const h = remoteFixture();
    const views = remoteCatalog('openai-shared');
    const model = 'gpt-4o-audio-preview';
    views[0].models.codex![0].id = model;
    views[0].models.codex![0].group = 'custom:openai-shared';
    h.save({ ...remoteChoice, model, scopeId: 'old-run' });
    h.remote.mockResolvedValueOnce(views);
    await h.scope.restore('task');
    expect(h.state().baseline).toBeNull();
    expect(h.state().current).toMatchObject({ ...remoteChoice, model });
  });
  it.each([{ status: 'retired' }, { availability: 'requires_payment' }, { mode: 'image' }])(
    'rejects a remote catalog entry outside new-route admission: %j', async flags => {
      const h = remoteFixture();
      const before = h.state();
      const views = remoteCatalog('openai-shared');
      Object.assign(views[0].models.codex![0], flags);
      h.remote.mockResolvedValueOnce(views);
      await expect(h.scope.restore('task')).rejects.toThrow(
        flags.availability === 'requires_payment' ? 'INVALID_PARAMS' : 'MODEL_SELECTION_UNAVAILABLE');
      expect(h.state()).toEqual(before);
      expect(h.applyModel).not.toHaveBeenCalled();
      expect(h.switchHarness).not.toHaveBeenCalled();
    },
  );
  it.each(['provider', 'model'] as const)('preserves the baseline when the remote %s is disabled after restart', async disabled => {
    const h = remoteFixture();
    const before = h.state();
    const views = remoteCatalog('openai-shared');
    if (disabled === 'provider') views[0].suspended = true;
    else views[0].models.codex![0].disabled = true;
    h.remote.mockResolvedValueOnce(views);
    await expect(h.scope.restore('task')).rejects.toThrow('unavailable');
    expect(h.state()).toEqual(before);
    expect(h.applyModel).not.toHaveBeenCalled();
    expect(h.switchHarness).not.toHaveBeenCalled();
    expect(h.guard).not.toHaveBeenCalled();
  });
  // #6759: the model can remain in the catalog after its Harness route is
  // removed or disabled. Exercise the production resolver and persisted restore.
  it.each(['agent-removed', 'route-missing', 'route-disabled'] as const)(
    'preserves the baseline when the remote Harness is unavailable: %s', async reason => {
      const h = remoteFixture();
      const before = h.state();
      const views = remoteCatalog('openai-shared');
      if (reason === 'agent-removed') views[0].agents = [];
      else if (reason === 'route-missing') views[0].routing = {};
      else views[0].routing.codex!.disabled = true;
      h.remote.mockResolvedValueOnce(views);
      await expect(createScheduledModelScope(h.deps).restore('task')).rejects.toThrow('unavailable');
      expect(h.state()).toEqual(before);
      expect(h.applyModel).not.toHaveBeenCalled();
      expect(h.switchHarness).not.toHaveBeenCalled();
      expect(h.guard).not.toHaveBeenCalled();
    },
  );
  it.each(['archived', 'deleted', 'missing'])('defers a %s replacement to the runner without querying either catalog', async status => {
    const h = remoteFixture('share:test', status);
    const before = h.state();
    h.remote.mockRejectedValue(new Error('REMOTE_AGENT_SHARE_PAUSED'));
    const localChoice = { ...remoteChoice, providerId: 'openai' };
    await expect(h.apply('task', localChoice)).resolves.toEqual(localChoice);
    expect(h.remote).not.toHaveBeenCalled();
    expect(h.guard).not.toHaveBeenCalled();
    expect(h.applyModel).not.toHaveBeenCalled();
    expect(h.switchHarness).not.toHaveBeenCalled();
    expect(h.state()).toEqual(before);
  });
  it.each(['archived', 'deleted'])('preserves the saved remote source for runner recovery of a %s target', async status => {
    const h = remoteFixture('share:test', status);
    await expect(h.apply('task', remoteChoice)).resolves.toEqual(remoteChoice);
    expect(h.remote).not.toHaveBeenCalled();
    expect(h.applyModel).not.toHaveBeenCalled();
    expect(h.switchHarness).not.toHaveBeenCalled();
  });
  it('retains the scope and task when the sharing host rejects access', async () => {
    const h = remoteFixture();
    h.remote.mockRejectedValueOnce(new Error('REMOTE_AGENT_SHARE_PAUSED'));
    await expect(h.scope.restore('task')).rejects.toThrow('REMOTE_AGENT_SHARE_PAUSED');
    expect(h.state().baseline).not.toBeNull();
    expect(h.applyModel).not.toHaveBeenCalled();
    expect(h.guard).not.toHaveBeenCalled();
  });
  it('rejects a missing local provider without guessing a remote source', async () => {
    const h = remoteFixture(null);
    await expect(h.scope.restore('task')).rejects.toThrow('provider unavailable');
    expect(h.remote).not.toHaveBeenCalled();
    expect(h.state().baseline).not.toBeNull();
  });
});

// Unit regression: a missing model in a stale subscription directory must recover
// before automation dispatch, and uncertainty must not retire the owner's baseline.
describe('scheduled model discovery recovery', () => {
  const missing = (): ProviderView => ({ ...provider('custom'), subscriptionAccountPool: 'openai',
    subscriptionReadUnavailable: true, models: { pi: [] } });
  it.each(['custom', null])('recovers the same saved model with source %s before returning its route', async providerId => {
    const readProviders = vi.fn().mockResolvedValueOnce([missing()]).mockResolvedValue([provider('custom')]);
    const refreshProvider = vi.fn(async () => {});
    expect(await resolveScheduledModelSelectionWithRefresh({ ...selection, providerId }, { readProviders, refreshProvider, assertCurrent: () => {} }))
      .toMatchObject({ model: selection.model, providerId: selection.providerId });
    expect(refreshProvider).toHaveBeenCalledExactlyOnceWith('custom');
  });
  it.each([true, false].flatMap(uncertain => ['custom', null].map(providerId => ({ uncertain, providerId }))))
  ('classifies still missing membership with uncertain=$uncertain and source=$providerId', async ({ uncertain, providerId }) => {
    const view: ProviderView = { ...missing(), subscriptionReadUnavailable: uncertain ? true : undefined };
    const refreshProvider = vi.fn(async () => {});
    await expect(resolveScheduledModelSelectionWithRefresh({ ...selection, providerId }, {
      readProviders: async () => [view], refreshProvider, assertCurrent: () => {},
    })).rejects.toThrow(uncertain ? 'MODEL_CATALOG_UNCONFIRMED' : 'MODEL_SELECTION_UNAVAILABLE');
    expect(refreshProvider).toHaveBeenCalledOnce();
  });
  it('preserves an already resolvable implicit route and never refreshes an unrelated explicit source', async () => {
    const views = [missing(), provider('available')];
    const refreshProvider = vi.fn(async () => {});
    const deps = { readProviders: async () => views, refreshProvider, assertCurrent: () => {} };
    await expect(resolveScheduledModelSelectionWithRefresh({ ...selection, providerId: null }, deps))
      .resolves.toMatchObject({ providerId: 'available', model: selection.model });
    await expect(resolveScheduledModelSelectionWithRefresh({ ...selection, providerId: 'removed' }, deps))
      .rejects.toThrow('MODEL_SELECTION_UNAVAILABLE');
    expect(refreshProvider).not.toHaveBeenCalled();
  });
  it('keeps suspension authoritative and rejects an owner switch during refresh', async () => {
    const refreshProvider = vi.fn(async () => {});
    await expect(resolveScheduledModelSelectionWithRefresh(selection, {
      readProviders: async () => [{ ...missing(), suspended: true }], refreshProvider, assertCurrent: () => {},
    })).rejects.toThrow('MODEL_SELECTION_UNAVAILABLE');
    expect(refreshProvider).not.toHaveBeenCalled();
    let current = true;
    await expect(resolveScheduledModelSelectionWithRefresh(selection, {
      readProviders: async () => [missing()], refreshProvider: async () => { current = false; },
      assertCurrent: () => { if (!current) throw new Error('owner changed'); },
    })).rejects.toThrow('owner changed');
  });
});

// Greptile P1 regression: a temporary switch to a plugin engine narrows permissionMode to a mode
// that plugin supports (e.g. acceptEdits → default). The scheduled baseline must capture and
// restore the owner's original permissionMode across both built-in and cross-plugin switches.
describe('scheduled baseline permissionMode preservation', () => {
  it('captures permissionMode once and restores it after temporary plugin switches narrow the row', async () => {
    let profile: ScheduledModelSelection = {
      agentKind: 'claude-code',
      agentDeviceId: null,
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
      effort: 'high',
      fastMode: false,
      permissionMode: 'acceptEdits',
    };
    let baseline: string | null = null;
    const switchHarness = vi.fn(async (route: ScheduledModelSelection) => {
      profile = {
        ...route,
        permissionMode: route.agentKind === 'acp' ? 'default' : (route.permissionMode ?? profile.permissionMode),
      };
      return { engineReady: true };
    });
    const applyModel = vi.fn(async (route: ScheduledModelSelection) => {
      profile = { ...profile, ...route };
    });
    const scope = createScheduledModelScope({
      createId: () => 'scope-perm',
      read: async () => ({ profile, baseline }),
      write: async (_id, value) => { baseline = value ? JSON.stringify(value) : null; },
      isBusy: () => false,
      apply: async (_id, route) => applyScheduledModelSelection(route, {
        getTarget: async () => ({
          agentKind: profile.agentKind,
          providerId: profile.providerId,
          agentDeviceId: profile.agentDeviceId,
          status: 'active',
          source: 'desktop',
        }),
        isBusy: () => false,
        resolveSelection: async (next) => next,
        switchHarness,
        applyModel,
      }),
    });

    await scope.begin('task');
    // Temporary switch to plugin engine narrows permissionMode to 'default'.
    await applyScheduledModelSelection({
      agentKind: 'acp',
      agentDeviceId: null,
      model: 'gemini-4',
      providerId: 'acp-plugin:agy:agy',
      effort: 'high',
      fastMode: false,
    }, {
      getTarget: async () => ({ agentKind: profile.agentKind, providerId: profile.providerId, agentDeviceId: null, status: 'active', source: 'desktop' }),
      isBusy: () => false,
      resolveSelection: async (next) => next,
      switchHarness,
      applyModel,
    });
    expect(profile.permissionMode).toBe('default');
    // A second automation reuses the original baseline without overwriting its saved permissionMode.
    await scope.begin('task');
    expect(JSON.parse(baseline!)).toMatchObject({ permissionMode: 'acceptEdits' });

    // Restoring the original built-in engine passes permissionMode='acceptEdits' back through switchHarness.
    await scope.restore('task');
    expect(baseline).toBeNull();
    expect(switchHarness).toHaveBeenLastCalledWith(expect.objectContaining({
      agentKind: 'claude-code',
      permissionMode: 'acceptEdits',
    }));
    expect(profile.permissionMode).toBe('acceptEdits');
  });

  // 2026-11-26: a bound task on a remote plugin engine (e.g. Antigravity on Mac Studio) must be
  // able to switch temporarily to a local built-in model (PR auto-follow) and restore back to the
  // remote plugin engine with its agentDeviceId and permissionMode intact; temporary remote
  // unreachability must preserve the baseline for retry, while raw wire peers stay refused.
  it('switches a remote plugin-engine task to local built-in and restores remote ACP with device and permissionMode', async () => {
    const REMOTE_ENGINE = 'acp-plugin:antigravity:agy';
    let profile: ScheduledModelSelection = {
      agentKind: 'acp',
      agentDeviceId: 'studio',
      model: 'gemini-3-pro',
      providerId: REMOTE_ENGINE,
      effort: 'high',
      fastMode: false,
      permissionMode: 'bypassPermissions',
    };
    let baseline: string | null = null;
    let studioOnline = true;
    const resolveSelection = createScheduledModelSelectionResolver({
      readRemoteProviders: async () => [],
      readSshCodexProviders: async () => [],
      resolveLocalSelection: async (route) => route,
      resolvePluginEngineSelection: async (route) => {
        if (route.agentDeviceId === 'studio' && !studioOnline) {
          throw new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] studio offline');
        }
        return route;
      },
    });
    const switchHarness = vi.fn(async (route: ScheduledModelSelection) => {
      profile = {
        ...route,
        agentDeviceId: route.agentDeviceId ?? null,
        permissionMode: route.permissionMode ?? 'default',
      };
      return { engineReady: true };
    });
    const applyModel = vi.fn(async (route: ScheduledModelSelection) => {
      profile = { ...profile, ...route };
    });
    const apply = (route: ScheduledModelSelection) => applyScheduledModelSelection(route, {
      getTarget: async () => ({
        agentKind: profile.agentKind,
        providerId: profile.providerId,
        agentDeviceId: profile.agentDeviceId,
        status: 'active',
        source: 'desktop',
      }),
      isBusy: () => false,
      resolveSelection,
      switchHarness,
      applyModel,
    });
    const recoverUnavailableBaseline = vi.fn(async () => true);
    const scope = createScheduledModelScope({
      createId: () => 'remote-acp-scope',
      read: async () => ({ profile, baseline }),
      write: async (_id, value) => { baseline = value ? JSON.stringify(value) : null; },
      isBusy: () => false,
      apply: async (_id, route) => apply(route),
      recoverUnavailableBaseline,
    });

    await scope.begin('task');
    expect(JSON.parse(baseline!)).toMatchObject({
      agentKind: 'acp',
      agentDeviceId: 'studio',
      providerId: REMOTE_ENGINE,
      permissionMode: 'bypassPermissions',
    });

    // Temporary switch to local Codex override succeeds.
    await apply({
      agentKind: 'codex',
      agentDeviceId: null,
      model: 'gpt-5.4',
      providerId: 'openai',
      effort: 'medium',
      fastMode: false,
    });
    expect(profile).toMatchObject({ agentKind: 'codex', agentDeviceId: null, model: 'gpt-5.4' });

    // If the remote computer is temporarily unreachable on restore, retain the saved baseline.
    studioOnline = false;
    await expect(scope.restore('task')).rejects.toThrow('REMOTE_AGENT_DEVICE_UNREACHABLE');
    expect(baseline).not.toBeNull();
    expect(recoverUnavailableBaseline).not.toHaveBeenCalled();

    // Once reachable again, restore switches back to the remote plugin engine with its device and mode.
    studioOnline = true;
    await scope.restore('task');
    expect(baseline).toBeNull();
    expect(profile).toMatchObject({
      agentKind: 'acp',
      agentDeviceId: 'studio',
      providerId: REMOTE_ENGINE,
      model: 'gemini-3-pro',
      permissionMode: 'bypassPermissions',
    });

    // Raw wire peers remain refused for both target and destination plugin-engine locations.
    expect(() => assertScheduledHarnessSupported(
      { agentKind: 'acp', status: 'active', source: 'desktop', agentDeviceId: sharedTaskGuestPeer('task-1', 'member-1', 'peer-1') },
      'codex',
      null,
    )).toThrow('cannot be used for scheduled tasks');
    expect(() => assertScheduledHarnessSupported(
      { agentKind: 'codex', status: 'active', source: 'desktop' },
      'acp',
      providerShareGuestPeer('share-1', 'member-1', 'peer-2'),
    )).toThrow('cannot be used for scheduled tasks');

    // Scheduler, IM, collaboration, and teammate tasks can all switch to/from a plugin engine,
    // while SSH targets remain refused.
    for (const target of [
      { agentKind: 'acp' as const, status: 'active', source: 'scheduler', providerId: REMOTE_ENGINE },
      { agentKind: 'acp' as const, status: 'active', source: 'feishu', providerId: REMOTE_ENGINE },
      { agentKind: 'acp' as const, status: 'active', source: 'telegram', providerId: REMOTE_ENGINE },
      { agentKind: 'acp' as const, status: 'active', source: 'bot', providerId: REMOTE_ENGINE },
      { agentKind: 'acp' as const, status: 'active', source: 'desktop', orcaRole: 'lead', providerId: REMOTE_ENGINE },
    ]) {
      expect(() => assertScheduledHarnessSupported(target, 'codex', null)).not.toThrow();
    }
    expect(() => assertScheduledHarnessSupported(
      { agentKind: 'codex', status: 'active', source: 'scheduler' },
      'acp',
      'studio',
      REMOTE_ENGINE,
    )).not.toThrow();
    expect(() => assertScheduledHarnessSupported(
      { agentKind: 'codex', status: 'active', source: 'desktop', remoteHostId: 'ssh-box' },
      'acp',
      null,
      REMOTE_ENGINE,
    )).toThrow('SSH automation targets must keep their current Harness');
  });
});

// 测试价值
// - 生产入口与可观察结果：经 createHandleSetModel（maker:set-model 真实业务体）与
//   createSelectSameAgentModel，在任务处于定时任务临时覆盖期间（DB 行是临时引擎，
//   scheduled_model_baseline 保存用户原引擎）修改模型或思考强度时：
//   (1) 直接对所见插件引擎基线校验并更新 scheduled_model_baseline，不误用临时引擎目录报
//       provider unavailable，也不改动 DB 临时行与运行中临时会话；
//   (2) 远端插件引擎基线走 admitRemotePluginEngineTarget；
//   (3) 内置引擎基线（如 claude-code，临时行在 acp/codex）同样按基线引擎目录校验并更新基线；
//   (4) 跨切到临时行同引擎（acp 基线 -> codex，经 switchSessionAgent -> selectSameAgentModel）
//       走存量路由，不被拦截进 acp 基线，正确暂存 codex 意图。
// - Bug／规则依据：2026-12-03 线上回归（定时任务把 acp 任务临时切到 codex 后，任务界面显示
//   acp 模型与推理强度，但调节推理强度或切换模型触发 maker:set-model 落入 codex 目录校验报错
//   provider "acp-plugin:..." is unavailable / 未能切换模型）。
// - 现有覆盖缺口：既有测试只覆盖了 maker:set-effort/set-fast-mode（updateSavedScheduledAxis）与
//   scheduledModelScope.begin/restore，未覆盖存在 scheduled_model_baseline 时的 maker:set-model。
// - 最小失败输入：sessions.agent_kind='codex' + scheduled_model_baseline={agentKind:'acp',
//   providerId:'acp-plugin:_root__cindy-antigravity-acp:agy', model:'gemini-4-neon', effort:'xhigh'}，
//   调用 handleSetModel(id, 'gemini-4-neon', 'acp-plugin:...', undefined, {effort:'high', fastMode:false}, {source:'user'})。
// - tier：unit（进程内 fake DB 与端口注入，零 Electron / 网络 / 外部进程）。
describe('maker:set-model while a temporary scheduledModelBaseline is active', () => {
  async function setupSetModelHarness(
    rowOverrides: {
      agentKind: string;
      model: string;
      providerId: string | null;
      effort?: string | null;
      fastMode?: boolean;
      scheduledModelBaseline: string | null;
      remoteHostId?: string | null;
      agentDeviceId?: string | null;
    },
    portOverrides: {
      disableRemotePluginAdmission?: boolean;
      disableRemoteProviders?: boolean;
      remoteProviders?: unknown[];
      choiceStore?: ReturnType<typeof testModelChoiceStore>;
      subscriptionProvider?: ProviderView;
    } = {},
  ) {
    const { createHandleSetModel } = await import('../sessionRuntimeSelectionApply.js');
    const { createSelectSameAgentModel } = await import('../sessionRuntimeSelectionLanding.js');
    const { createSharedTaskSettingGuard } = await import('../sharedTaskSetting.js');
    const { createPendingAgentSwitchRegistry } = await import('../sessionAgentSwitchHandler.js');
    const { setCurrentDbClient, clearCurrentDbClient } = await import('../../localDb/client/current.js');
    type SelectionPorts = import('../sessionRuntimeSelectionApply.js').SessionRuntimeSelectionPorts;

    const id = 'scheduled-override-task';
    const row = {
      status: 'active',
      source: 'desktop',
      orcaRole: null,
      orcaRemoteLead: null,
      remoteHostId: null,
      agentDeviceId: null,
      sdkSessionId: 'sdk-temp',
      effort: 'high',
      fastMode: false,
      updatedAt: 1,
      workingDir: '/tmp/project',
      contextTokens: 0,
      contextWindow: 0,
      ...rowOverrides,
    };
    const db = {
      drizzle: {
        select: () => ({
          from: () => ({
            where: () => ({
              limit: async () => [row],
            }),
          }),
        }),
      },
    };
    setCurrentDbClient(db as never, 'fixture-owner');
    const pending = createPendingAgentSwitchRegistry(portOverrides.choiceStore);
    const persistSessionFields = vi.fn(async () => {});
    const broadcastSessionPatched = vi.fn();
    const broadcastSessionRuntimeProjection = vi.fn(async () => {});
    const assertModelRouteUsable = vi.fn(async (agent: string, _model: string, pid: string | null) => {
      if (pid?.startsWith('acp-plugin:')) {
        throw new Error(`[INVALID_PARAMS] provider "${pid}" is unavailable; select an available provider before sending`);
      }
      if (agent === 'codex' && pid === 'anthropic') {
        throw new Error('[INVALID_PARAMS] provider "anthropic" is unavailable for codex');
      }
      return undefined;
    });
    const admitPluginEngineTarget = vi.fn((target: { providerId: string; model: string; effort?: unknown }) => ({
      model: target.model,
      effort: typeof target.effort === 'string' ? target.effort : '',
      engineName: 'Antigravity',
    }));
    const admitRemotePluginEngineTarget = vi.fn(async (_deviceId: string, target: { providerId: string; model: string; effort?: unknown }) => ({
      model: target.model,
      effort: typeof target.effort === 'string' ? target.effort : '',
      engineName: 'Remote Antigravity',
    }));
    const updateScheduledPreference = vi.fn(async (
      _sessionId: string,
      patch: Record<string, unknown> | null,
      expectedBaseline?: string | null,
    ) => {
      if (expectedBaseline !== undefined && row.scheduledModelBaseline !== expectedBaseline) return false;
      if (patch === null) {
        row.scheduledModelBaseline = null;
      } else if (row.scheduledModelBaseline) {
        row.scheduledModelBaseline = JSON.stringify({ ...JSON.parse(row.scheduledModelBaseline), ...patch });
      }
      return true;
    });
    const runtimeSetModel = vi.fn();
    const maker = {
      requiresCodexThreadHostTransfer: async () => false,
      getSession: () => ({
        id,
        agentKind: row.agentKind === 'cc' ? 'claude-code' : row.agentKind,
        model: row.model,
        isTurnRunning: () => false,
        setModel: runtimeSetModel,
        setEffort: vi.fn(),
        setFastMode: vi.fn(),
      }),
      getSessionMeta: async () => ({
        agentKind: row.agentKind === 'cc' ? 'claude-code' : row.agentKind,
      }),
      closeSession: vi.fn(),
    };
    const providers = [
      ...(portOverrides.subscriptionProvider ? [portOverrides.subscriptionProvider] : []),
      {
        id: 'anthropic',
        connected: true,
        agents: ['claude-code'],
        models: {
          'claude-code': [
            { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', mode: 'chat', efforts: ['low', 'high', 'max'], defaultEffort: 'high', supportsFastMode: false },
          ],
        },
      },
      {
        id: 'openai',
        connected: true,
        agents: ['codex'],
        models: {
          codex: [
            { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', mode: 'chat', efforts: ['low', 'high', 'max'], defaultEffort: 'high', supportsFastMode: false },
          ],
        },
      },
    ];
    const readUsableAgentDeviceProviders = vi.fn(async () => (portOverrides.remoteProviders ?? providers));
    const { resolveVerifiedContextWindow } = await import('../../../shared/sessionContextWindow.js');
    const resolveVerifiedContextWindowForSelection: SelectionPorts['resolveConfiguredContextWindow'] =
      (catalog, agent, providerId, model, budget) => resolveVerifiedContextWindow(catalog, agent, providerId, model, budget);
    const handleSetModel = createHandleSetModel(() => ({
      maker,
      agentSwitchPending: pending,
      agentSwitchDeps: {
        admitPluginEngineTarget,
        ...(portOverrides.disableRemotePluginAdmission ? {} : { admitRemotePluginEngineTarget }),
        onPendingSwitchChanged: vi.fn(),
      },
      broadcastSessionRuntimeProjection,
      assertReviewSettingsUnlocked: async () => {},
      canApplyAutomaticRuntimeSelection: () => true,
      applyAgentDeviceRuntimeSelection: vi.fn(),
      assertModelRouteUsable,
      ...(portOverrides.disableRemoteProviders ? {} : { readUsableAgentDeviceProviders }),
      resolvePendingRuntimeAxisPatch: vi.fn(),
      rehydrateColdPiRuntimeForWindowVerification: vi.fn(),
      updateScheduledPreference,
      reconcileBotModelRoute: { acceptTaskChoice: vi.fn(async () => {}) },
      log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
      localModelWindowSwitchErrorCode: (code: string) => code,
      wakeSessionInputAfterCredentialSwitch: vi.fn(),
      pendingCredentialSwitchHolder: null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      isSessionInTurn: () => false,
      contextOverflowRolloverHolder: null,
      getPendingCredentialSwitchTarget: () => undefined,
      captureSharedTaskSettingGuard: () => createSharedTaskSettingGuard(undefined, id, { admitted: false }),
      registerPendingCredentialSwitchForSession: vi.fn(),
      agentInputCoordinatorHolder: null,
      getSessionDbAgentKind: () => (row.agentKind as 'cc' | 'codex' | 'pi'),
      broadcastSessionPatched,
      persistSessionFields,
      markRemoteSettingPersistedInsideHandler: vi.fn(),
      getDesktopProviderService: () => ({ listProviders: async () => providers }),
      resolveConfiguredContextWindow: resolveVerifiedContextWindowForSelection,
      readStoredSessionContextWindowBudget: async () => null,
      listSshCodexProviders: vi.fn(async () => []),
      getCodexProxyAuthInjectionState: () => null,
      recordSessionContextSnapshot: vi.fn(async () => {}),
    } as unknown as SelectionPorts));
    const selectSameAgentModel = createSelectSameAgentModel({
      applySessionRuntimeSelection: (sessionId, model, providerId, selection, options) =>
        handleSetModel(sessionId, model, providerId, undefined, selection, options),
    });
    return {
      id,
      row,
      pending,
      handleSetModel,
      selectSameAgentModel,
      providers,
      assertModelRouteUsable,
      admitPluginEngineTarget,
      admitRemotePluginEngineTarget,
      readUsableAgentDeviceProviders,
      updateScheduledPreference,
      persistSessionFields,
      broadcastSessionPatched,
      runtimeSetModel,
      cleanup: () => clearCurrentDbClient(),
    };
  }

  // #15363, unit. Exercise the runtime writer, idle switch and before-send route resolution
  // on the original failed queue head. No scheduler baseline or live account is involved.
  it('sends the failed head once on the explicitly selected local runtime', async () => {
    const { AgentInputCoordinator } = await import('../agent-input-coordinator.desktop');
    const { applyPendingAgentSwitchIfIdle } = await import('../sessionAgentSwitchHandler');
    const { createKeepSessionTaskChoice, createSessionControlRuntimeWriter } = await import('../sessionControlRuntimeWriter');
    const { createSessionControlService } = await import('../sessionControlService');
    const { getSessionRuntimeControlSnapshot } = await import('../sessionRuntimeControl');
    const { runModelGroupBeforeSend } = await import('../../model-groups/applyTurnRouting');
    const store = testModelChoiceStore(() => 'fixture-owner');
    const model = 'gpt-6.2-astra';
    const h = await setupSetModelHarness({ agentKind: 'codex', model, providerId: 'openai', scheduledModelBaseline: null }, { choiceStore: store });
    h.row.source = 'bot';
    const profile = { agentKind: 'codex' as const, model, providerId: 'openai', agentDeviceId: null, effort: 'high' as const, fastMode: false };
    const deps = {
      getSessionRow: async () => ({ ...h.row, id: h.id }), getLiveSession: () => ({ isTurnRunning: () => false }),
      pendingSwitches: h.pending, selectSameAgentModel: h.selectSameAgentModel,
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as import('../sessionAgentSwitchHandler').MakerSessionAgentSwitchHandlerDeps;
    const writer = createSessionControlRuntimeWriter({
      agentSwitchPending: h.pending, agentSwitchDeps: deps, assertModelRouteUsable: async () => undefined,
      getDesktopProviderService: () => ({ listProviders: async () => h.providers as never }),
      keepSessionTaskChoice: createKeepSessionTaskChoice({
        updateScheduledPreference: h.updateScheduledPreference,
        reconcileBotModelRoute: { acceptTaskChoice: async () => {} },
      }), readSessionRuntimeProfiles: async () => ({
        baseline: profile, effective: profile, control: getSessionRuntimeControlSnapshot(h.id), pendingMutation: null,
      }), readUsableAgentDeviceProviders: async () => [], shouldApplyExclusiveProviderRerouteLive: () => false,
      applySessionRuntimeSelection: (id, m, p, s, options) => h.handleSetModel(id, m, p, undefined, s, options),
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
    });
    const control = createSessionControlService({
      setSessionRuntime: writer,
      sessionExists: async () => true,
      isPluginEngineTask: async () => false,
      getLiveSession: () => null,
    } as never);
    const staleSelection = vi.fn(async () => { throw new Error('fixture route unavailable'); });
    const persisted = vi.fn();
    const dispatched = vi.fn();
    const accepted = vi.fn();
    const botGroup = vi.fn(async () => ({ type: 'route' as const, id: 'bot-profile' }));
    const { createMakerSendTransaction } = await import('../makerSendTransaction');
    const { getMainClassicalStyle, getResolvedMainLocale } = await import('../../i18n.desktop');
    const local: import('../makerSendTransaction').MakerSendTransactionSession = {
      id: h.id, instanceId: 'local', agentKind: 'codex', workDir: '/repo', remoteHostId: null, isTurnRunning: () => false,
      send: async (_input, options) => {
        await options?.beforeProviderStart?.();
        await options?.onAccepted?.();
        options?.onDispatching?.();
        dispatched(h.row.agentDeviceId, h.row.providerId, h.row.model);
        return { accepted: true };
      },
    };
    const transaction = createMakerSendTransaction({
      getMainClassicalStyle, getResolvedMainLocale,
      readMcpAppModelContext: async () => ({ text: '', assertCurrent: async () => {}, consume: () => {} }),
      getSession: () => local, getSessionMeta: async () => ({}), closeSession: vi.fn(), closeSessionIfCurrent: vi.fn(),
      preflightBotRuntimeResources: vi.fn(), ensureRemoteReadyForSessionStart: vi.fn(),
      statDirectory: async () => ({ isDirectory: () => true }), checkWorkDirExists: async () => true,
      isOrcaMcpHydrated: () => true, buildCreateOptsWithStderr: x => x, synthesizeOrcaVendorOptionsFromDb: async () => false,
      readSessionExtraDirsFromDb: async () => [], readSessionWorkingDirFromDb: async () => '/repo',
      readWorkingDirectoryRecoveryCreateOpts: async () => ({ agentKind: 'codex', workingDir: '/repo', model }),
      withRehydrateCloseSuppressed: async (_id, fn) => fn(), bootstrapSession: vi.fn(),
      markOrcaRoleIfNeeded: vi.fn(), broadcastSessionCreated: vi.fn(), prepareSendUserMessage: async (_id, m) => m as string,
      createDbMessage: async (_id, row) => { persisted(row.clientId); },
      isSessionRunningError: () => false, log: { info: vi.fn(), warn: vi.fn() },
      applyPendingAgentSwitch: async id => {
        await applyPendingAgentSwitchIfIdle(deps, id);
        await runModelGroupBeforeSend({
          readSession: async () => h.row, readDeferredChoice: store.read,
          resolveDeferredSelection: staleSelection, readBotProfileModelGroup: botGroup,
          evaluateTurnRouting: async () => ({ action: 'keep' }),
        } as never, id);
      },
    });
    const coordinator = new AgentInputCoordinator({
      sendToAgent: async (...args) => (await transaction.sendToAgentAccepted(...args)).outcome,
      getAgentKind: () => 'codex', getSdkSessionId: async () => undefined,
      isTurnRunning: () => false, hasPendingInteraction: () => false, emitProjection: vi.fn(),
      touchUserSend: vi.fn(async () => {}), createUserMessage: vi.fn(), steerToAgent: vi.fn(), abortSession: vi.fn(),
      onAcceptedQueuedMessage: accepted,
    });
    const clientId = 'original';
    const owner = await import('../../ownerContext');
    const fixtureDir = await mkdtemp(join(tmpdir(), 'cindy-next-send-'));
    const ownerId = vi.spyOn(owner, 'activeDataOwnerId').mockReturnValue('fixture-owner');
    const ownerPath = vi.spyOn(owner, 'ownerScopedPath').mockImplementation((...parts) => join(fixtureDir, ...parts));
    try {
      const previous = await store.write(h.id, { kind: 'route', selection: { type: 'route', id: 'old' }, options: {} });
      coordinator.enqueue(h.id, { clientId, text: 'fixture', persistedContent: 'fixture', workingDir: '/repo',
        chatMessage: { clientId, role: 'user', content: 'fixture', createdAt: '2026-01-01', isStreaming: false },
        createOpts: { agentKind: 'codex', workingDir: '/repo', model, permissionMode: 'default' },
      } as Parameters<typeof coordinator.enqueue>[1]);
      await vi.waitFor(() => expect(coordinator.getProjection(h.id).recovery).toMatchObject({ kind: 'queue-head', clientId }));
      expect(persisted).not.toHaveBeenCalled();
      const selectLocal = (preserveModelGroupBinding: boolean) => control.setSessionRuntime({
        targetSessionId: h.id, expectedGeneration: getSessionRuntimeControlSnapshot(h.id).generation, preserveModelGroupBinding,
        patch: { harness: 'codex', model, providerId: 'openai', agentDeviceId: null },
      });
      expect(await selectLocal(true)).toMatchObject({ ok: true, effectiveBoundary: 'next_send' });
      expect((await store.read(h.id))?.raw).toBe(previous);
      const result = await selectLocal(false);
      expect(result).toMatchObject({ ok: true, status: 'deferred', effectiveBoundary: 'next_send' });
      coordinator.resume(h.id);
      expect(coordinator.getProjection(h.id).recovery).toMatchObject({ kind: 'queue-head', clientId });
      await coordinator.retryLastError(h.id, clientId);
      await vi.waitFor(() => expect(dispatched, coordinator.getProjection(h.id).error ?? '').toHaveBeenCalledOnce());
      expect((await coordinator.retryLastErrorWithOutcome(h.id, clientId)).outcome).toBe('superseded');
      expect(persisted).toHaveBeenCalledExactlyOnceWith(clientId);
      expect(dispatched).toHaveBeenCalledExactlyOnceWith(null, 'openai', model);
      expect(accepted).toHaveBeenCalledOnce();
      expect(staleSelection).toHaveBeenCalledOnce();
      expect(botGroup).toHaveBeenCalledExactlyOnceWith(h.id);
      expect(coordinator.getProjection(h.id).pendingQueue).toHaveLength(0);
    } finally {
      ownerPath.mockRestore();
      ownerId.mockRestore();
      h.cleanup();
      await rm(fixtureDir, { recursive: true, force: true });
    }
  });

  // #15376 (unit): the confirmed window belongs to the newly selected subscription.
  // Existing same-model tests use identical provider and base catalogs, hiding this mismatch.
  it('lands a same-model Claude subscription change with an account-specific verified window', async () => {
    const model = 'claude-opus-5-5';
    const providerId = 'anthropic-sub-bbbbbbbb';
    const provider = {
      id: providerId, agents: ['claude-code'], connected: true, subscriptionPool: 'anthropic', routing: {},
      models: { 'claude-code': [{ id: model, name: model, efforts: ['high'], defaultEffort: 'high',
        contextWindow: 1_000_000, contextWindowVerified: true }] },
    } as unknown as ProviderView;
    const h = await setupSetModelHarness({
      agentKind: 'cc', model, providerId: 'anthropic-sub-aaaaaaaa', scheduledModelBaseline: null,
    }, { subscriptionProvider: provider });
    try {
      const result = await h.selectSameAgentModel(h.id, {
        targetAgentKind: 'claude-code', model, providerId, effort: 'high', fastMode: false,
        sameAgentSelection: true, confirmedContextWindow: 1_000_000,
      }, true);
      expect(result).toMatchObject({ deferred: false, effectiveProviderId: providerId, effectiveModelId: model });
    } finally {
      h.cleanup();
    }
  });

  it('updates a saved ACP plugin baseline on effort and model changes without hitting the temporary codex catalog', async () => {
    const AGY = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const initialBaseline = JSON.stringify({
      scopeId: 'sched-scope-1',
      agentKind: 'acp',
      agentDeviceId: null,
      model: 'gemini-4-neon',
      providerId: AGY,
      effort: 'xhigh',
      fastMode: false,
      permissionMode: 'bypassPermissions',
    });
    const h = await setupSetModelHarness({
      agentKind: 'codex',
      model: 'auto',
      providerId: 'xd',
      effort: 'high',
      scheduledModelBaseline: initialBaseline,
    });
    try {
      // 1. Adjust effort on the same plugin model (exact path of the reasoning slider).
      const effortResult = await h.handleSetModel(
        h.id, 'gemini-4-neon', AGY, undefined,
        { effort: 'high', fastMode: false, taskChoice: true },
        { source: 'user' },
      );
      expect(effortResult).toMatchObject({
        deferred: false,
        superseded: false,
        persistedRoute: true,
        effectiveModelId: 'gemini-4-neon',
        effectiveProviderId: AGY,
      });
      expect(h.assertModelRouteUsable).not.toHaveBeenCalled();
      expect(h.persistSessionFields).not.toHaveBeenCalled();
      expect(h.runtimeSetModel).not.toHaveBeenCalled();
      expect(JSON.parse(h.row.scheduledModelBaseline!)).toMatchObject({
        agentKind: 'acp',
        providerId: AGY,
        model: 'gemini-4-neon',
        effort: 'high',
        fastMode: false,
        permissionMode: 'bypassPermissions',
      });

      // 2. Switch to another model within the same plugin engine and clear any stale switch intent.
      await h.pending.set(h.id, { targetAgentKind: 'claude-code', model: 'claude-opus-4-6', providerId: 'anthropic' });
      const modelResult = await h.handleSetModel(
        h.id, 'gemini-4-pro', AGY, undefined,
        { effort: 'medium', fastMode: false },
        { source: 'user' },
      );
      expect(modelResult).toMatchObject({
        deferred: false,
        superseded: false,
        persistedRoute: true,
        effectiveModelId: 'gemini-4-pro',
        effectiveProviderId: AGY,
      });
      expect(JSON.parse(h.row.scheduledModelBaseline!)).toMatchObject({
        model: 'gemini-4-pro',
        effort: 'medium',
      });
      expect(h.pending.get(h.id)).toBeUndefined();

      // 3. Reject mismatched provider, Fast mode, and supersede on concurrent baseline CAS mismatch.
      await expect(
        h.handleSetModel(h.id, 'gemini-4-pro', 'acp-plugin:other:eng', undefined, { effort: 'medium', fastMode: false }, { source: 'user' }),
      ).rejects.toThrow('cannot switch to another engine or model source');
      await expect(
        h.handleSetModel(h.id, 'gemini-4-pro', AGY, undefined, { effort: 'medium', fastMode: true }, { source: 'user' }),
      ).rejects.toThrow('Fast is unavailable for plugin engines');

      h.updateScheduledPreference.mockResolvedValueOnce(false);
      await expect(
        h.handleSetModel(h.id, 'gemini-4-pro', AGY, undefined, { effort: 'low', fastMode: false }, { source: 'user' }),
      ).resolves.toMatchObject({ deferred: false, superseded: true });
    } finally {
      h.cleanup();
    }
  });

  it('validates a remote ACP plugin baseline through admitRemotePluginEngineTarget', async () => {
    const AGY = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const h = await setupSetModelHarness({
      agentKind: 'codex',
      model: 'auto',
      providerId: 'xd',
      scheduledModelBaseline: JSON.stringify({
        scopeId: 'sched-remote-1',
        agentKind: 'acp',
        agentDeviceId: 'studio-mac',
        model: 'gemini-4-neon',
        providerId: AGY,
        effort: 'xhigh',
        fastMode: false,
      }),
    });
    try {
      const result = await h.handleSetModel(
        h.id, 'gemini-4-pro', AGY, undefined,
        { effort: 'high', fastMode: false },
        { source: 'user' },
      );
      expect(result).toMatchObject({ deferred: false, superseded: false, effectiveModelId: 'gemini-4-pro' });
      expect(h.admitRemotePluginEngineTarget).toHaveBeenCalledWith('studio-mac', {
        providerId: AGY,
        model: 'gemini-4-pro',
        effort: 'high',
      });
      expect(h.admitPluginEngineTarget).not.toHaveBeenCalled();
      expect(JSON.parse(h.row.scheduledModelBaseline!)).toMatchObject({
        agentDeviceId: 'studio-mac',
        model: 'gemini-4-pro',
        effort: 'high',
      });
    } finally {
      h.cleanup();
    }
  });

  it('validates and updates a built-in scheduled baseline even while the DB row is temporarily on another engine', async () => {
    const h = await setupSetModelHarness({
      agentKind: 'acp',
      model: 'gemini-4-neon',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      scheduledModelBaseline: JSON.stringify({
        scopeId: 'sched-builtin-1',
        agentKind: 'claude-code',
        agentDeviceId: null,
        model: 'claude-sonnet-4-6',
        providerId: 'anthropic',
        effort: 'low',
        fastMode: false,
      }),
    });
    try {
      // providerId=undefined means "keep the projected baseline's provider (anthropic)".
      const result = await h.handleSetModel(
        h.id, 'claude-opus-4-6', undefined, undefined,
        { effort: 'high', fastMode: false },
        { source: 'user' },
      );
      expect(result).toMatchObject({
        deferred: false,
        superseded: false,
        persistedRoute: true,
        effectiveModelId: 'claude-opus-4-6',
        effectiveProviderId: 'anthropic',
      });
      expect(h.assertModelRouteUsable).toHaveBeenCalledWith('claude-code', 'claude-opus-4-6', 'anthropic');
      expect(JSON.parse(h.row.scheduledModelBaseline!)).toMatchObject({
        agentKind: 'claude-code',
        providerId: 'anthropic',
        model: 'claude-opus-4-6',
        effort: 'high',
        fastMode: false,
      });
    } finally {
      h.cleanup();
    }
  });

  it.each([true, false])('restores an explicit Pi thinking choice (%s) from the persisted baseline', async thinking => {
    const baseline: ScheduledModelSelection = {
      agentKind: 'pi', agentDeviceId: null, model: 'owner-pi', providerId: 'pi-provider', effort: 'high', fastMode: false,
    };
    const targetModel = { id: 'next-pi', name: 'Next Pi', mode: 'chat', efforts: ['high'], defaultEffort: 'high', supportsFastMode: false } as CatalogModel;
    const piProvider = { ...provider('pi-provider'), agents: ['pi'], models: { pi: [targetModel] } } satisfies ProviderView;
    const harness = await setupSetModelHarness({
      agentKind: 'pi', model: 'temporary-pi', providerId: 'temporary-provider',
      scheduledModelBaseline: JSON.stringify({ ...baseline, agentDeviceId: 'studio', scopeId: 'sched-pi' }),
    }, { remoteProviders: [piProvider] });
    try {
      await expect(harness.handleSetModel(harness.id, targetModel.id, 'pi-provider', undefined,
        { effort: 'high', fastMode: false, thinking }, { source: 'user' })).resolves.toMatchObject({ persistedRoute: true });
      expect(harness.runtimeSetModel).not.toHaveBeenCalled();
      const scope = createScheduledModelScope({
        createId: () => 'unused',
        read: async () => ({ profile: selection, baseline: harness.row.scheduledModelBaseline }),
        write: async (_id, saved) => { harness.row.scheduledModelBaseline = saved ? JSON.stringify(saved) : null; },
        isBusy: () => false,
        apply: async (_id, saved) => applyScheduledModelSelection(saved, {
          getTarget: async () => ({ agentKind: 'pi', agentDeviceId: null, status: 'active' }),
          isBusy: () => false,
          resolveSelection: async (route) => resolveScheduledModelSelection(route, [piProvider]),
          switchHarness: async (route) => {
            expect(route).toMatchObject({ model: targetModel.id, thinking });
            return { engineReady: true };
          },
          applyModel: async (route) => { expect(route).toMatchObject({ model: targetModel.id, thinking }); },
        }),
      });
      await scope.restore(harness.id);
      expect(harness.row.scheduledModelBaseline).toBeNull();
    } finally {
      harness.cleanup();
    }
  });

  it('still allows switchSessionAgent -> selectSameAgentModel to stage a pick targeting the temporary DB engine', async () => {
    const AGY = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const initialBaseline = JSON.stringify({
      scopeId: 'sched-cross-1',
      agentKind: 'acp',
      agentDeviceId: null,
      model: 'gemini-4-neon',
      providerId: AGY,
      effort: 'xhigh',
      fastMode: false,
    });
    const h = await setupSetModelHarness({
      agentKind: 'codex',
      model: 'auto',
      providerId: 'xd',
      scheduledModelBaseline: initialBaseline,
    });
    try {
      const staged = await h.selectSameAgentModel(
        h.id,
        {
          targetAgentKind: 'codex',
          model: 'gpt-6.2-astra',
          providerId: 'openai',
          effort: 'max',
          fastMode: false,
          sameAgentSelection: true,
        },
        false,
      );
      expect(staged).toMatchObject({ deferred: true, superseded: false });
      expect(h.pending.get(h.id)).toMatchObject({
        sameAgentSelection: true,
        targetAgentKind: 'codex',
        model: 'gpt-6.2-astra',
        providerId: 'openai',
        effort: 'max',
      });
      // Original baseline stays intact until the user's staged choice lands on send.
      expect(h.row.scheduledModelBaseline).toBe(initialBaseline);
    } finally {
      h.cleanup();
    }
  });

  it('fails closed for remote baselines without remote admission and validates remote/legacy built-in axes', async () => {
    const AGY = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    // 1. Remote ACP baseline without admitRemotePluginEngineTarget (e.g. Node Host) fails closed.
    const hostAcp = await setupSetModelHarness({
      agentKind: 'codex',
      model: 'auto',
      providerId: 'xd',
      scheduledModelBaseline: JSON.stringify({
        scopeId: 'sched-host-acp',
        agentKind: 'acp',
        agentDeviceId: 'studio-mac',
        model: 'gemini-4-neon',
        providerId: AGY,
        effort: 'xhigh',
        fastMode: false,
      }),
    }, { disableRemotePluginAdmission: true });
    try {
      await expect(
        hostAcp.handleSetModel(hostAcp.id, 'gemini-4-pro', AGY, undefined, { effort: 'high', fastMode: false }, { source: 'user' }),
      ).rejects.toThrow('switching to a plugin engine on another computer is not available here');
    } finally {
      hostAcp.cleanup();
    }

    // 2. Remote built-in baseline without readUsableAgentDeviceProviders fails closed; with it, rejects unsupported axes.
    const remoteBaseline = JSON.stringify({
      scopeId: 'sched-remote-builtin',
      agentKind: 'claude-code',
      agentDeviceId: 'studio-mac',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
      effort: 'high',
      fastMode: true,
    });
    const noRemoteBuiltIn = await setupSetModelHarness({
      agentKind: 'codex',
      model: 'auto',
      providerId: 'xd',
      scheduledModelBaseline: remoteBaseline,
    }, { disableRemoteProviders: true });
    try {
      await expect(
        noRemoteBuiltIn.handleSetModel(noRemoteBuiltIn.id, 'claude-opus-4-6', undefined, undefined, { effort: 'high', fastMode: false }, { source: 'user' }),
      ).rejects.toThrow('remote execution is not available here');
    } finally {
      noRemoteBuiltIn.cleanup();
    }

    const withRemoteBuiltIn = await setupSetModelHarness({
      agentKind: 'codex',
      model: 'auto',
      providerId: 'xd',
      scheduledModelBaseline: remoteBaseline,
    });
    try {
      await expect(
        withRemoteBuiltIn.handleSetModel(withRemoteBuiltIn.id, 'claude-opus-4-6', undefined, undefined, { effort: 'high', fastMode: true }, { source: 'user' }),
      ).rejects.toThrow('Fast is unavailable');
      // 3. Empty model is rejected without corrupting the saved baseline.
      await expect(
        withRemoteBuiltIn.handleSetModel(withRemoteBuiltIn.id, '   ', undefined, undefined, undefined, { source: 'user' }),
      ).rejects.toThrow('model is required');
      expect(withRemoteBuiltIn.row.scheduledModelBaseline).toBe(remoteBaseline);

      // 4. Legacy non-atomic SET_MODEL clamps unsupported inherited fastMode=true -> false against target catalog.
      const clamped = await withRemoteBuiltIn.handleSetModel(
        withRemoteBuiltIn.id, 'claude-opus-4-6', undefined, undefined, undefined, { source: 'user' },
      );
      expect(clamped).toMatchObject({ deferred: false, superseded: false, effectiveModelId: 'claude-opus-4-6' });
      expect(withRemoteBuiltIn.readUsableAgentDeviceProviders).toHaveBeenCalledWith('studio-mac', 'claude-code', 'claude-opus-4-6', 'anthropic');
      expect(JSON.parse(withRemoteBuiltIn.row.scheduledModelBaseline!)).toMatchObject({
        model: 'claude-opus-4-6',
        providerId: 'anthropic',
        effort: 'high',
        fastMode: false,
      });
    } finally {
      withRemoteBuiltIn.cleanup();
    }
  });
});

// 测试价值
// - 生产入口与可观察结果：createScheduledModelScope().restoreBeforeSend（普通发送、send_to_session 直投、模型组发送前判定、
//   调度器无覆盖触发都先调它）+ 真实的远程插件引擎准入。待恢复的基线指向断路的另一台电脑时，消息按当前路线发出、
//   基线保留；链路恢复后下一次发送切回基线并清掉它。
// - Bug／规则依据：#15218（2026-12-03 任务 82d281ad：基线指向熔断的远程插件引擎，send_to_session 报 INTERNAL，消息没发出）。
// - 现有覆盖缺口：restore() 的失败用例只断言抛错与基线保留，发送路径据此整条失败；没有远程插件引擎基线的用例。
// - 最小失败输入：当前路线为本机 Codex，基线为远程插件引擎，对方 listEngines 抛 DEVICE_UNRESPONSIVE。
// - tier：unit（注入的读写与对方电脑应答）。
describe('a send while the saved baseline points at an unreachable computer', () => {
  const ENGINE = 'acp-plugin:_ns__local__dsh-acp:dsh';
  const engine = {
    key: '_ns__local__dsh-acp:dsh', providerId: ENGINE, ghostId: '_ns__local__dsh-acp', harnessId: 'dsh',
    name: 'DeepSeek Harness', availability: { state: 'available' }, models: [{ id: 'deepseek-v4', displayName: 'DeepSeek V4' }],
    remoteUse: { supported: true, enabled: true },
  };
  function fixture() {
    const owner: ScheduledModelSelection = {
      agentKind: 'acp', model: 'deepseek-v4', providerId: ENGINE, agentDeviceId: 'remote-device', effort: null, fastMode: false,
    };
    let profile: ScheduledModelSelection = {
      agentKind: 'codex', model: 'gpt-6.2-sol', providerId: 'openai', agentDeviceId: null, effort: 'high', fastMode: false,
    };
    let baseline: string | null = JSON.stringify({ ...owner, scopeId: 'run-1' });
    let reachable = false;
    let epoch = 'owner-a';
    const recoverUnavailableBaseline = vi.fn(async () => true);
    const onRestoreDeferred = vi.fn();
    const apply = vi.fn(async (_id: string, saved: ScheduledModelSelection) => {
      const admitted = await admitRemotePluginEngineSwitchTarget({
        listEngines: async () => {
          if (!reachable) throw createDeviceUnresponsiveError(saved.agentDeviceId!);
          return { ok: true, result: [engine] };
        },
        unreachableCode: 'REMOTE_AGENT_DEVICE_UNREACHABLE',
      }, saved.agentDeviceId!, { providerId: saved.providerId, model: saved.model });
      profile = { ...saved, model: admitted.model };
    });
    const deps = {
      read: async () => ({ profile, baseline }),
      write: async (_id: string, value: unknown) => { baseline = value ? JSON.stringify(value) : null; },
      isBusy: vi.fn(() => false), createId: () => 'run-2', ownerEpoch: () => epoch,
      apply, recoverUnavailableBaseline, onRestoreDeferred,
    };
    return { scope: createScheduledModelScope(deps), deps, owner, recoverUnavailableBaseline, onRestoreDeferred,
      state: () => ({ profile, baseline }), reconnect: () => { reachable = true; }, switchOwner: () => { epoch = 'owner-b'; } };
  }

  it('sends on the current route, keeps the baseline, and switches back once the link recovers', async () => {
    const h = fixture();
    const before = h.state();
    await expect(h.scope.restoreBeforeSend('task')).resolves.toBeUndefined();
    expect(h.state()).toEqual(before);
    expect(h.onRestoreDeferred).toHaveBeenCalledWith('task', expect.objectContaining({ code: 'REMOTE_AGENT_DEVICE_UNREACHABLE' }));
    // A network failure is not an unavailable model: the companion fallback never retires the baseline.
    expect(h.recoverUnavailableBaseline).not.toHaveBeenCalled();

    h.reconnect();
    await h.scope.restoreBeforeSend('task');
    expect(h.state()).toMatchObject({ profile: h.owner, baseline: null });
    expect(h.onRestoreDeferred).toHaveBeenCalledOnce();
  });

  it('still reports a busy task and an account change to the send', async () => {
    const busy = fixture();
    busy.deps.apply.mockRejectedValueOnce(new ScheduledModelSelectionBusyError('waits for the current turn'));
    await expect(busy.scope.restoreBeforeSend('task')).rejects.toBeInstanceOf(ScheduledModelSelectionBusyError);

    const moved = fixture();
    moved.deps.apply.mockImplementationOnce(async () => { moved.switchOwner(); throw new Error('offline'); });
    await expect(moved.scope.restoreBeforeSend('task')).rejects.toThrow('Account changed');
    expect(moved.onRestoreDeferred).not.toHaveBeenCalled();
  });
});
