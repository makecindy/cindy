import type { FastMode } from '@cindy/maker-shared/agent-capabilities';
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
  assertScheduledCompanionModelSupported,
  createScheduledModelScope,
  createScheduledModelSelectionResolver,
  reconcileResolvedSelectionRoute,
  reconcileScheduledModelRouteBeforeBaseline,
  retargetScheduledModelBaseline,
  recordScheduledBoundByokModel,
  resolveScheduledModelSelection,
  resolveScheduledModelSelectionWithRefresh,
  type ScheduledModelSelection,
  ScheduledModelSelectionApplyError,
  ScheduledModelSelectionBusyError,
} from '../scheduledModelSelection';
import { admitPluginEngineSwitchTarget, admitRemotePluginEngineSwitchTarget } from '../pluginEngineSessionAdmission';
import type { PluginEngineView } from '../../../shared/pluginEngines';
import { createDeviceUnresponsiveError } from '../../device-link/responsivenessTracker';
import { AgentInputCoordinator } from '../agent-input-coordinator.desktop';
import { applyPendingAgentSwitchIfIdle, createPendingAgentSwitchRegistry } from '../sessionAgentSwitchHandler';
import { createKeepSessionTaskChoice, createSessionControlRuntimeWriter } from '../sessionControlRuntimeWriter';
import { createSessionControlService } from '../sessionControlService';
import { getSessionRuntimeControlSnapshot } from '../sessionRuntimeControl';
import { runModelGroupBeforeSend } from '../../model-groups/applyTurnRouting';
import { createMakerSendTransaction } from '../makerSendTransaction';
import { getMainClassicalStyle, getResolvedMainLocale } from '../../i18n.desktop';
import { createHandleSetModel } from '../sessionRuntimeSelectionApply.js';
import { createSelectSameAgentModel } from '../sessionRuntimeSelectionLanding.js';
import { createSharedTaskSettingGuard } from '../sharedTaskSetting.js';
import { setCurrentDbClient, clearCurrentDbClient } from '../../localDb/client/current.js';
import { hasScheduledModelOverride } from '../../../shared/scheduledCompanionModel.js';
import { parseScheduledModelBaseline } from '../../../shared/scheduledModelBaseline.js';

const selection: ScheduledModelSelection = {
  agentKind: 'pi', model: 'test-model', providerId: 'custom', effort: null, fastMode: false,
};

describe('saved scheduling defaults', () => {
  it('does not use the database default for speed as a model override', () => {
    expect(hasScheduledModelOverride({ fastMode: false })).toBe(false);
  });

  it.each([
    { model: 'scheduled-model', fastMode: false },
    { providerId: 'scheduled-provider' },
    { effort: 'low' },
    { fastMode: true },
    { fastMode: 'ultrafast' as const },
  ])('recognizes a saved override %j', (override) => {
    expect(hasScheduledModelOverride(override)).toBe(true);
  });
});

describe('ACP companion scheduled model admission', () => {
  it.each(['codex', 'acp'] as const)('rejects an explicit %s route', (agentKind) => {
    const target = { agentKind: 'acp' as const, source: 'bot', status: 'active', providerId: 'acp-plugin:fixture:engine' };
    const route = { ...selection, agentKind, providerId: target.providerId };
    expect(() => assertScheduledCompanionModelSupported(target, { modelAgentKind: route.agentKind, model: route.model }))
      .toThrow('Clear the model override');
  });

  it('admits inherited companion models and explicit routes for ordinary ACP tasks', () => {
    const target = { agentKind: 'acp' as const, source: 'bot', status: 'active' };
    expect(() => assertScheduledCompanionModelSupported(target, { fastMode: false })).not.toThrow();
    expect(() => assertScheduledCompanionModelSupported({ ...target, source: 'desktop' }, { fastMode: 'ultrafast' })).not.toThrow();
  });
});

describe('scheduled BYOK model diagnostics', () => {
  const supplier = 'byok-fixture';
  const model = 'byok-fixture/sonnet';
  const engine: PluginEngineView = {
    key: 'fixture:engine', providerId: 'acp-plugin:fixture:engine', ghostId: 'fixture', harnessId: 'engine',
    name: 'Fixture engine', availability: { state: 'available' }, models: [],
    permissionModes: [], defaultPermissionMode: 'default', byokModelRelay: true,
    hostModelRouting: { protocols: ['anthropic-messages'] },
  };
  const route: ScheduledModelSelection = { ...selection, agentKind: 'acp', providerId: `${engine.providerId}@${supplier}`, model };

  it.each([
    { name: 'selected engine and supplier', engines: [{ ...engine, boundByokModels: { [supplier]: [model] } }], label: model },
    { name: 'another engine only', engines: [engine, { ...engine, key: 'other:engine', boundByokModels: { [supplier]: [model] } }], label: '[redacted]' },
  ])('checks a scheduled BYOK model against the $name', ({ engines, label }) => {
    const admitted = admitPluginEngineSwitchTarget(route, engines);
    const resolved = recordScheduledBoundByokModel({ ...route, model: admitted.model }, engines);
    expect(new ScheduledModelSelectionApplyError(resolved, 'superseded').message)
      .toContain(`model: ${label}, source: ${route.providerId}`);
  });

  it.each([
    { providerId: 'byok-other', boundModel: model },
    { providerId: supplier, boundModel: 'byok-fixture/opus' },
  ])('keeps a scheduled BYOK model redacted without an exact supplier and model binding (%j)', ({ providerId, boundModel }) => {
    const engines = [{ ...engine, boundByokModels: { [providerId]: [boundModel] } }];
    expect(() => admitPluginEngineSwitchTarget(route, engines)).toThrow();
    const resolved = recordScheduledBoundByokModel({ ...route }, engines);
    expect(new ScheduledModelSelectionApplyError(resolved, 'superseded').message).toContain('model: [redacted]');
  });

  it('redacts a credential-shaped scheduled model even when it appears in the bound model list', () => {
    const unsafe = { ...route, model: 'byok-fixture/ghp_synthetic-fixture' };
    const engines = [{ ...engine, boundByokModels: { [supplier]: [unsafe.model] } }];
    const admitted = admitPluginEngineSwitchTarget(unsafe, engines);
    const resolved = recordScheduledBoundByokModel({ ...unsafe, model: admitted.model }, engines);
    expect(new ScheduledModelSelectionApplyError(resolved, 'superseded').message).toContain('model: [redacted]');
  });
});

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
  it('clears a matching legacy scope without applying or changing the runtime', async () => {
    const h = scopeFixture();
    const clearNoop = vi.fn(async (id: string) => { await h.deps.write(id, null); return true; });
    const scope = createScheduledModelScope({ ...h.deps, clearNoop });
    await scope.begin('task');
    await scope.restoreBeforeSend('task');
    expect(clearNoop).toHaveBeenCalledOnce();
    expect(h.deps.apply).not.toHaveBeenCalled();
    expect(h.state()).toEqual({ profile: h.original, baseline: null });
  });

  it('keeps a noop baseline when the task binding still points elsewhere', async () => {
    const h = scopeFixture();
    await h.scope.begin('task');
    const clearNoop = vi.fn(async () => true);
    const bindingMatchesBaseline = vi.fn(() => false);
    const scope = createScheduledModelScope({ ...h.deps, clearNoop, bindingMatchesBaseline });
    await scope.restoreBeforeSend('task');
    expect(bindingMatchesBaseline).toHaveBeenCalledOnce();
    expect(clearNoop).not.toHaveBeenCalled();
    expect(h.deps.apply).not.toHaveBeenCalled();
    expect(h.state().baseline).not.toBeNull();
  });

  it('reconciles a retargeted binding before restoring a non-noop baseline', async () => {
    const h = scopeFixture();
    await h.scope.begin('task');
    h.automate();
    const clearNoop = vi.fn(async () => true);
    const reconcileBinding = vi.fn(async () => {});
    const scope = createScheduledModelScope({ ...h.deps, clearNoop, reconcileBinding });
    await scope.restoreBeforeSend('task');
    expect(reconcileBinding).toHaveBeenCalledOnce();
    expect(clearNoop).not.toHaveBeenCalled();
    expect(h.deps.apply).toHaveBeenCalledOnce();
    expect(h.state().baseline).toBeNull();
  });

  it('stops restoration when a committed recovery marker is handled', async () => {
    const h = scopeFixture();
    await h.scope.begin('task');
    h.automate();
    const recoverCommittedBinding = vi.fn(async () => true);
    const reconcileBinding = vi.fn(async () => {});
    const scope = createScheduledModelScope({ ...h.deps, recoverCommittedBinding, reconcileBinding });
    await scope.restoreBeforeSend('task');
    expect(recoverCommittedBinding).toHaveBeenCalledOnce();
    expect(reconcileBinding).not.toHaveBeenCalled();
    expect(h.deps.apply).not.toHaveBeenCalled();
    expect(h.state().baseline).not.toBeNull();
  });

  it('keeps committed binding recovery failures send-blocking', async () => {
    const h = scopeFixture();
    await h.scope.begin('task');
    h.automate();
    const recoverCommittedBinding = vi.fn(async () => {
      throw new ScheduledModelSelectionBusyError('Scheduled model recovery is pending; retry the send');
    });
    const onRestoreDeferred = vi.fn();
    const scope = createScheduledModelScope({ ...h.deps, recoverCommittedBinding, onRestoreDeferred });
    await expect(scope.restoreBeforeSend('task')).rejects.toBeInstanceOf(ScheduledModelSelectionBusyError);
    expect(onRestoreDeferred).not.toHaveBeenCalled();
  });

  it('keeps the baseline when binding reconciliation cannot be saved', async () => {
    const h = scopeFixture();
    await h.scope.begin('task');
    h.automate();
    const clearNoop = vi.fn(async () => true);
    const reconcileBinding = vi.fn(async () => false);
    const scope = createScheduledModelScope({ ...h.deps, clearNoop, reconcileBinding });
    await expect(scope.restoreBeforeSend('task')).rejects.toBeInstanceOf(ScheduledModelSelectionBusyError);
    expect(clearNoop).not.toHaveBeenCalled();
    expect(h.deps.apply).not.toHaveBeenCalled();
    expect(h.state().baseline).not.toBeNull();
  });

  it('restores a genuinely different runtime through the original restoration path', async () => {
    const h = scopeFixture();
    const clearNoop = vi.fn(async () => true);
    const scope = createScheduledModelScope({ ...h.deps, clearNoop });
    await scope.begin('task');
    h.automate();
    await scope.restoreBeforeSend('task');
    expect(clearNoop).not.toHaveBeenCalled();
    expect(h.deps.apply).toHaveBeenCalledOnce();
    expect(h.state()).toEqual({ profile: h.original, baseline: null });
  });

  it('rechecks a disabled permanent baseline before applying the old route for a send', async () => {
    const h = scopeFixture();
    const recoverDisabledBaseline = vi.fn(async () => {
      h.choose();
      return true;
    });
    const scope = createScheduledModelScope({ ...h.deps, recoverDisabledBaseline });
    await scope.begin('task');
    h.automate();
    const expected = h.state().baseline;
    await scope.restoreBeforeSend('task', { hasImages: true });
    expect(recoverDisabledBaseline).toHaveBeenCalledExactlyOnceWith('task', expected, { hasImages: true });
    expect(h.deps.apply).not.toHaveBeenCalled();
    expect(h.state()).toMatchObject({ profile: { model: 'new-owner-model' }, baseline: null });
  });

  it('does not restore the old baseline when it changes during the pre-send check', async () => {
    const h = scopeFixture();
    const scope = createScheduledModelScope({
      ...h.deps,
      recoverDisabledBaseline: async () => {
        h.choose();
        return false;
      },
    });
    await scope.begin('task');
    h.automate();
    await expect(scope.restoreBeforeSend('task')).rejects.toBeInstanceOf(ScheduledModelSelectionBusyError);
    expect(h.deps.apply).not.toHaveBeenCalled();
  });

  it('retains a pending bot profile even when the remaining axes match', async () => {
    const h = scopeFixture();
    await h.scope.begin('task');
    await h.deps.write('task', { ...parseScheduledModelBaseline(h.state().baseline), pendingBotProfileVersion: 3 });
    const clearNoop = vi.fn(async () => true);
    await createScheduledModelScope({ ...h.deps, clearNoop }).restoreBeforeSend('task');
    expect(clearNoop).not.toHaveBeenCalled();
    expect(h.deps.apply).not.toHaveBeenCalled();
    expect(parseScheduledModelBaseline(h.state().baseline)?.pendingBotProfileVersion).toBe(3);
  });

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

  it('persists, updates, preserves, and clears modelGroupId across baseline reuse', async () => {
    const h = scopeFixture();
    await h.scope.begin('task', { modelGroupId: ' src:sonnet ' });
    expect(parseScheduledModelBaseline(h.state().baseline)).toMatchObject({
      scopeId: 'scope-1',
      modelGroupId: 'src:sonnet',
    });

    await h.scope.begin('task');
    expect(parseScheduledModelBaseline(h.state().baseline)?.modelGroupId).toBe('src:sonnet');

    await h.scope.begin('task', { modelGroupId: 'src:opus' });
    expect(parseScheduledModelBaseline(h.state().baseline)).toMatchObject({
      scopeId: 'scope-1',
      modelGroupId: 'src:opus',
    });

    await h.scope.begin('task', { modelGroupId: null });
    expect(parseScheduledModelBaseline(h.state().baseline)?.modelGroupId).toBeUndefined();
    expect(parseScheduledModelBaseline(h.state().baseline)?.scopeId).toBe('scope-1');

    expect(parseScheduledModelBaseline(JSON.stringify({
      scopeId: 'bad-blank',
      modelGroupId: '   ',
      agentKind: 'codex',
      model: 'gpt',
      providerId: 'openai',
      effort: null,
      fastMode: false,
    }))).toBeNull();
    expect(parseScheduledModelBaseline(JSON.stringify({
      scopeId: 'bad-long',
      modelGroupId: 'x'.repeat(257),
      agentKind: 'codex',
      model: 'gpt',
      providerId: 'openai',
      effort: null,
      fastMode: false,
    }))).toBeNull();
  });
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
  it.each([null, 'shared:owner'])('restores the original Agent location %j after restart', async (device) => {
    const h = scopeFixture('high', false, device);
    const scopeId = await h.scope.begin('task');
    h.automate();
    await createScheduledModelScope(h.deps).restore('task', scopeId);
    expect(h.state()).toEqual({ profile: h.original, baseline: null });
  });
  it.each([
    { device: null, prepare: false }, { device: 'shared:owner', prepare: false },
    { device: 'shared:owner', prepare: true },
  ])('upgrades a legacy baseline before a location change: %j', async ({ device, prepare }) => {
    const h = scopeFixture('high', false, device);
    const { agentDeviceId: _location, ...legacy } = h.original;
    await h.deps.write('task', { ...legacy, scopeId: 'legacy-scope' });
    if (prepare) await h.deps.write('task', { ...legacy, scopeId: 'legacy-scope', pendingBotProfileVersion: 2 });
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
  it('does not capture an old baseline when preparing the saved choice fails', async () => {
    const h = scopeFixture();
    const prepareBaseline = vi.fn(async () => { throw new ScheduledModelSelectionBusyError('waiting'); });
    const scope = createScheduledModelScope({ ...h.deps, prepareBaseline });
    await expect(scope.begin('task')).rejects.toThrow(ScheduledModelSelectionBusyError);
    expect(h.state().baseline).toBeNull();
    await h.scope.begin('task');
    expect(await scope.begin('task')).toBe('scope-1');
    expect(prepareBaseline).toHaveBeenCalledTimes(1);
  });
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
  it('restores an Ultrafast owner after automation and restart', async () => {
    const h = scopeFixture('high', 'ultrafast');
    const scopeId = await h.scope.begin('task');
    h.automate();
    const restarted = createScheduledModelScope(h.deps);
    expect(await restarted.begin('task')).toBe(scopeId);
    await restarted.restore('task', scopeId);
    expect(h.state()).toEqual({ profile: h.original, baseline: null });
  });
  it.each(['new-save', 'legacy-restart'])('restores a no-effort owner after %s', async (mode) => {
    const h = scopeFixture('');
    const scopeId = await h.scope.begin('task');
    expect(JSON.parse(h.state().baseline!).effort).toBeNull();
    if (mode === 'legacy-restart') {
      await h.deps.write('task', { ...h.original, effort: '', scopeId });
    }
    h.automate();
    const scope = mode === 'legacy-restart' ? createScheduledModelScope(h.deps) : h.scope;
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
function fixture(agentKind: ScheduledModelSelection['agentKind'] = 'codex', agentDeviceId?: string | null) {
  let target: { agentKind: ScheduledModelSelection['agentKind']; agentDeviceId?: string | null; providerId?: string | null } = {
    agentKind, ...(agentDeviceId !== undefined ? { agentDeviceId } : {}),
  };
  return {
    getTarget: vi.fn(async () => ({ ...target, status: 'active' })),
    isBusy: vi.fn(() => false),
    resolveSelection: vi.fn(async (selection: ScheduledModelSelection) => selection),
    switchHarness: vi.fn(async (next: ScheduledModelSelection): Promise<{ engineReady: boolean; retryPending?: boolean; bootstrapError?: string }> => {
      target = {
        agentKind: next.agentKind,
        agentDeviceId: next.agentDeviceId === undefined ? target.agentDeviceId : next.agentDeviceId,
        providerId: next.providerId,
      };
      return { engineReady: true };
    }),
    applyModel: vi.fn(async (_selection: ScheduledModelSelection) => {}),
  };
}

describe('saved automation model selection at dispatch', () => {
  it.each([
    { current: null, chosen: 'shared:owner', expected: 'shared:owner', switches: true },
    { current: 'shared:owner', chosen: null, expected: null, switches: true },
    { current: 'shared:owner', chosen: undefined, expected: 'shared:owner', switches: false },
  ])('applies the selected Agent location: %j', async ({ current, chosen, expected, switches }) => {
    const deps = fixture('pi', current);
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
  it.each([null, 'office-pc'])('rejects a suspended remote source before applying to a task at %j', async (current) => {
    const selected = { ...provider('custom'), remoteInvocationEnabled: true, suspended: true };
    const providers = [selected, { ...provider('other'), remoteInvocationEnabled: true }];
    const choice = { ...selection, agentDeviceId: 'office-pc', effort: 'high' as const };
    const deps = { ...fixture('pi', current),
      resolveSelection: async (value: ScheduledModelSelection) => resolveScheduledModelSelection(value, providers),
    };
    await expect(applyScheduledModelSelection(choice, deps)).rejects.toThrow('MODEL_SELECTION_UNAVAILABLE');
    expect(deps.switchHarness).not.toHaveBeenCalled();
    expect(deps.applyModel).not.toHaveBeenCalled();

    selected.suspended = false;
    await expect(applyScheduledModelSelection(choice, deps)).resolves.toMatchObject(choice);
    expect(deps.applyModel).toHaveBeenCalledWith(expect.objectContaining(choice));
  });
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
  it('preserves an explicitly saved imported connection at dispatch', () => {
    const imported = { ...provider('custom'), subscriptionPoolAlias: true as const };
    expect(resolveScheduledModelSelection(selection, [provider('openai'), imported]))
      .toMatchObject({ providerId: 'custom', model: 'test-model' });
  });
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

const remoteChoice: ScheduledModelSelection = {
  agentKind: 'codex', model: 'test-model', providerId: 'openai-shared', effort: 'high', fastMode: false,
};
function remoteCatalog(id: string): ProviderView[] {
  return [{ id, connected: true, agents: ['codex'], routing: { codex: {} }, source: 'user', models: { codex: [{
    id: 'test-model', efforts: ['low', 'high'], defaultEffort: 'low', supportsFastMode: false,
  }] } }] as ProviderView[];
}
function remoteFixture(device: string | null = 'share:test', status = 'active',
  taskAgentKind: ScheduledModelSelection['agentKind'] = remoteChoice.agentKind) {
  let current: ScheduledModelSelection = { ...remoteChoice, agentKind: taskAgentKind, agentDeviceId: device };
  let baseline: string | null = JSON.stringify({ ...remoteChoice, scopeId: 'old-run' });
  const local = remoteCatalog('openai');
  const remote = vi.fn(async () => remoteCatalog('openai-shared'));
  const guard = vi.fn(async (_agent: string, _model: string, providerId: string | null) => {
    if (!local.some(p => p.id === providerId)) throw new Error('provider unavailable on this computer');
    return undefined;
  });
  const switchHarness = vi.fn(async (route: ScheduledModelSelection) => {
    current = { ...current, ...route };
    return { engineReady: true };
  });
  const applyModel = vi.fn(async (route: ScheduledModelSelection) => {
    current = { ...current, ...route };
  });
  const apply = async (_id: string, selection: ScheduledModelSelection, restoring = false) => applyScheduledModelSelection(selection, {
    restoring,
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
    apply: async (id: string, profile: ScheduledModelSelection) => { await apply(id, profile, true); },
  };
  return { deps, apply, remote, guard, switchHarness, applyModel, scope: createScheduledModelScope(deps),
    state: () => ({ current, baseline }), save: (value: unknown) => { baseline = JSON.stringify(value); } };
}

describe('automation restore uses the execution computer', () => {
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

describe('a saved choice without a location on a task that moved to another engine', () => {
  const choice: ScheduledModelSelection = { ...remoteChoice, providerId: 'openai' };

  it('runs on the automation computer when the current source does not carry the saved model', async () => {
    const h = remoteFixture('share:test', 'active', 'claude-code');
    h.remote.mockResolvedValueOnce([]);
    await expect(h.apply('task', choice)).resolves.toMatchObject({ ...choice, agentDeviceId: null });
    expect(h.remote).toHaveBeenCalledWith('share:test', 'codex', 'test-model', 'openai');
    expect(h.switchHarness).toHaveBeenCalledWith(expect.objectContaining({ ...choice, agentDeviceId: null }));
  });

  it('stays on the current source when it carries the saved model', async () => {
    const h = remoteFixture('other-device', 'active', 'claude-code');
    h.remote.mockResolvedValueOnce(remoteCatalog('openai'));
    await h.apply('task', choice);
    expect(h.guard).not.toHaveBeenCalled();
    expect(h.state().current).toMatchObject({ ...choice, agentDeviceId: 'other-device' });
  });

  it.each([
    { reason: 'the task still runs the saved engine', taskAgentKind: 'codex' as const },
    { reason: 'the location was chosen explicitly', override: { agentDeviceId: 'share:test' } },
    { reason: 'no source was saved', override: { providerId: null } },
    { reason: 'the owner selection is being restored', restoring: true },
    { reason: 'the source is only paused', failure: 'REMOTE_AGENT_SHARE_PAUSED' },
    { reason: 'this computer lacks the source too', override: { providerId: 'openai-shared' }, local: true },
  ])('keeps the original refusal when $reason', async ({ taskAgentKind = 'claude-code' as const, override, restoring, failure, local }) => {
    const h = remoteFixture('share:test', 'active', taskAgentKind);
    if (failure) h.remote.mockRejectedValueOnce(new Error(failure));
    else h.remote.mockResolvedValueOnce([]);
    await expect(h.apply('task', { ...choice, ...override }, restoring)).rejects.toThrow(failure ?? 'MODEL_SELECTION_UNAVAILABLE');
    expect(h.guard).toHaveBeenCalledTimes(local ? 1 : 0);
    expect(h.switchHarness).not.toHaveBeenCalled();
    expect(h.applyModel).not.toHaveBeenCalled();
  });
});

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
    await scope.begin('task');
    expect(JSON.parse(baseline!)).toMatchObject({ permissionMode: 'acceptEdits' });

    await scope.restore('task');
    expect(baseline).toBeNull();
    expect(switchHarness).toHaveBeenLastCalledWith(expect.objectContaining({
      agentKind: 'claude-code',
      permissionMode: 'acceptEdits',
    }));
    expect(profile.permissionMode).toBe('acceptEdits');
  });

  it.each([
    ['studio', 'studio', 'studio'],
    ['studio', undefined, 'studio'],
    [null, 'studio', 'studio'],
    ['studio', 'mini', 'mini'],
    ['studio', null, null],
  ] as const)('routes scheduled ACP from %s with device %s to %s', async (current, requested, expected) => {
    const route = { agentKind: 'acp' as const, providerId: 'acp-plugin:fixture:engine', model: 'test' };
    const switchHarness = vi.fn(async (_route: ScheduledModelSelection) => ({ engineReady: true }));
    await applyScheduledModelSelection({ ...route, agentDeviceId: requested, fastMode: false, effort: null }, {
      getTarget: async () => ({ agentKind: 'codex', status: 'active', agentDeviceId: current }),
      isBusy: () => false,
      resolveSelection: createScheduledModelSelectionResolver({
        readRemoteProviders: async () => [],
        readSshCodexProviders: async () => [],
        resolveLocalSelection: async value => value,
        resolvePluginEngineSelection: async value => value,
      }),
      switchHarness,
      applyModel: vi.fn(),
    });
    expect(switchHarness).toHaveBeenCalledWith(expect.objectContaining({ ...route, agentDeviceId: expected }));
  });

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

    await apply({
      agentKind: 'codex',
      agentDeviceId: null,
      model: 'gpt-5.4',
      providerId: 'openai',
      effort: 'medium',
      fastMode: false,
    });
    expect(profile).toMatchObject({ agentKind: 'codex', agentDeviceId: null, model: 'gpt-5.4' });

    studioOnline = false;
    await expect(scope.restore('task')).rejects.toThrow('REMOTE_AGENT_DEVICE_UNREACHABLE');
    expect(baseline).not.toBeNull();
    expect(recoverUnavailableBaseline).not.toHaveBeenCalled();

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
    const admitPluginEngineTarget = vi.fn((target: { providerId: string; model: string; effort?: unknown; fastMode?: FastMode; carriedFastMode?: FastMode }) => ({
      model: target.model,
      effort: typeof target.effort === 'string' ? target.effort : '',
      fastMode: target.fastMode ?? target.carriedFastMode ?? false,
      engineName: 'Antigravity',
    }));
    const admitRemotePluginEngineTarget = vi.fn(async (_deviceId: string, target: { providerId: string; model: string; effort?: unknown; fastMode?: FastMode; carriedFastMode?: FastMode }) => ({
      model: target.model,
      effort: typeof target.effort === 'string' ? target.effort : '',
      fastMode: target.fastMode ?? target.carriedFastMode ?? false,
      engineName: 'Remote Antigravity',
    }));
    const updateScheduledPreference = vi.fn(async (
      _sessionId: string,
      patch: Record<string, unknown> | null,
      expectedBaseline?: string | null,
      _repicked?: boolean,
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

  it('sends the failed head once on the explicitly selected local runtime', async () => {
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
    const failedHead = Promise.withResolvers<void>();
    const retrySettled = Promise.withResolvers<void>();
    const accepted = vi.fn();
    let retryStarted = false;
    const clientId = 'original';
    const botGroup = vi.fn(async () => ({ type: 'route' as const, id: 'bot-profile' }));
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
      planOrcaRosterNote: async () => null,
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
      closeSessionForRebuild: async () => {},
      sendToAgent: async (...args) => {
        try {
          return (await transaction.sendToAgentAccepted(...args)).outcome;
        } finally {
          if (retryStarted) retrySettled.resolve();
        }
      },
      getAgentKind: () => 'codex', getSdkSessionId: async () => undefined,
      isTurnRunning: () => false, hasPendingInteraction: () => false,
      emitProjection: ({ recovery }) => {
        if (recovery?.kind === 'queue-head' && recovery.clientId === clientId) failedHead.resolve();
      },
      touchUserSend: vi.fn(async () => {}), createUserMessage: vi.fn(), steerToAgent: vi.fn(), abortSession: vi.fn(),
      onAcceptedQueuedMessage: accepted,
    });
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
      await failedHead.promise;
      expect(coordinator.getProjection(h.id).recovery).toMatchObject({ kind: 'queue-head', clientId });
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
      retryStarted = true;
      expect((await coordinator.retryLastErrorWithOutcome(h.id, clientId)).outcome).toBe('resumed');
      await retrySettled.promise;
      expect(dispatched, coordinator.getProjection(h.id).error ?? '').toHaveBeenCalledOnce();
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
      expect(h.updateScheduledPreference.mock.lastCall?.[3]).toBe(false);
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
      expect(h.updateScheduledPreference.mock.lastCall?.[3]).toBe(true);
      expect(JSON.parse(h.row.scheduledModelBaseline!)).toMatchObject({
        model: 'gemini-4-pro',
        effort: 'medium',
      });
      expect(h.pending.get(h.id)).toBeUndefined();

      await expect(
        h.handleSetModel(h.id, 'gemini-4-pro', 'acp-plugin:other:eng', undefined, { effort: 'medium', fastMode: false }, { source: 'user' }),
      ).rejects.toThrow('cannot switch to another engine or model source');
      await expect(
        h.handleSetModel(h.id, 'gemini-4-pro', AGY, undefined, { effort: 'medium', fastMode: true }, { source: 'user' }),
      ).resolves.toMatchObject({ persistedRoute: true });
      expect(h.admitPluginEngineTarget).toHaveBeenLastCalledWith(expect.objectContaining({ fastMode: true }));
      expect(JSON.parse(h.row.scheduledModelBaseline!)).toMatchObject({ model: 'gemini-4-pro', fastMode: true });
      h.admitPluginEngineTarget.mockImplementationOnce(() => { throw new Error('speed not offered'); });
      await expect(
        h.handleSetModel(h.id, 'gemini-4-pro', AGY, undefined, { effort: 'medium', fastMode: 'ultrafast' }, { source: 'user' }),
      ).rejects.toThrow('speed not offered');
      expect(JSON.parse(h.row.scheduledModelBaseline!)).toMatchObject({ fastMode: true });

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
        carriedFastMode: false,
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
      expect(h.row.scheduledModelBaseline).toBe(initialBaseline);
    } finally {
      h.cleanup();
    }
  });

  it('fails closed for remote baselines without remote admission and validates remote/legacy built-in axes', async () => {
    const AGY = 'acp-plugin:_root__cindy-antigravity-acp:agy';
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
      await expect(
        withRemoteBuiltIn.handleSetModel(withRemoteBuiltIn.id, '   ', undefined, undefined, undefined, { source: 'user' }),
      ).rejects.toThrow('model is required');
      expect(withRemoteBuiltIn.row.scheduledModelBaseline).toBe(remoteBaseline);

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

describe('reconcileResolvedSelectionRoute', () => {
  const toEngine = (kind: string | null | undefined) => (kind === 'cc' ? 'claude-code' : (kind ?? 'codex')) as ScheduledModelSelection['agentKind'];

  it('updates provider and device when recovery moved the matching model route', () => {
    const resolved: ScheduledModelSelection = {
      agentKind: 'codex',
      agentDeviceId: null,
      model: 'gpt-6.3-astra',
      providerId: 'openai-a',
      effort: 'max',
      fastMode: false,
    };
    expect(reconcileResolvedSelectionRoute(resolved, {
      agentKind: 'codex',
      model: 'gpt-6.3-astra',
      providerId: 'openai-b',
      agentDeviceId: null,
    }, toEngine)).toEqual({
      ...resolved,
      providerId: 'openai-b',
      agentDeviceId: null,
    });
    expect(reconcileResolvedSelectionRoute(resolved, {
      agentKind: 'codex',
      model: 'gpt-6.3-astra',
      providerId: null,
      agentDeviceId: 'dev-remote',
    }, toEngine)).toEqual({
      ...resolved,
      providerId: null,
      agentDeviceId: 'dev-remote',
    });
  });

  it('keeps the resolved selection unchanged when engine or model differs', () => {
    const resolved: ScheduledModelSelection = {
      agentKind: 'codex',
      agentDeviceId: null,
      model: 'gpt-6.3-astra',
      providerId: 'openai-a',
      effort: 'max',
      fastMode: false,
    };
    expect(reconcileResolvedSelectionRoute(resolved, {
      agentKind: 'cc',
      model: 'gpt-6.3-astra',
      providerId: 'anthropic',
      agentDeviceId: null,
    }, toEngine)).toBe(resolved);
    expect(reconcileResolvedSelectionRoute(resolved, {
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai-b',
      agentDeviceId: null,
    }, toEngine)).toBe(resolved);
  });
});

  it('retargets the baseline account restoration slot with the aligned target', () => {
    const slot = (providerId: string) => providerId.replace(/-acct-.*$/, '');
    const next = retargetScheduledModelBaseline({
      scopeId: 'scope-1',
      agentKind: 'codex',
      providerId: 'openai-acct-a',
      model: 'gpt',
      accountId: 'acct-a',
      agentDeviceId: null,
      effort: 'low',
      fastMode: false,
      priorTaskAccounts: { 'openai-acct-a': 'acct-a', 'other-acct-x': 'x' },
    }, {
      agentKind: 'codex', providerId: 'openai-acct-b', model: 'gpt', agentDeviceId: null, accountId: 'acct-b',
    }, slot);
    expect(next).toMatchObject({
      providerId: 'openai-acct-b', model: 'gpt', accountId: 'acct-b', effort: 'low', fastMode: false,
    });
    expect(next.priorTaskAccounts).toEqual({ 'openai-acct-a': 'acct-b', 'other-acct-x': 'x' });
  });

  it('preserves prior local account restoration slots for a remote aligned target', () => {
    const slot = (providerId: string) => providerId.replace(/-acct-.*$/, '');
    const next = retargetScheduledModelBaseline({
      scopeId: 'scope-1',
      agentKind: 'codex',
      providerId: 'openai-acct-a',
      model: 'gpt',
      accountId: 'acct-a',
      agentDeviceId: null,
      effort: 'low',
      fastMode: false,
      priorTaskAccounts: { 'openai-acct-a': 'acct-a', 'other-acct-x': 'x' },
    }, {
      agentKind: 'codex', providerId: 'openai-acct-b', model: 'gpt', agentDeviceId: 'peer-mac',
    }, slot);
    expect(next).toMatchObject({
      providerId: 'openai-acct-b', model: 'gpt', accountId: null, agentDeviceId: 'peer-mac', effort: 'low', fastMode: false,
    });
    expect(next.priorTaskAccounts).toEqual({ 'openai-acct-a': 'acct-a', 'other-acct-x': 'x' });
  });
