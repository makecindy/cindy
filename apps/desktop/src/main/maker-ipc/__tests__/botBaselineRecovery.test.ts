import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import type { ProviderView } from '@cindy/model-providers';
import { isPluginEngineKind, makerToDbEngineKind } from '../../../shared/agentKindConversion';
import { createIpcError } from '../../../shared/ipc-errors';
import { parseScheduledModelBaseline } from '../../../shared/scheduledModelBaseline';
import { checkDeviceRoute } from '../../remote-agent/controller/deviceRouteCheck';
import { invokeProviderMetadataContinuity, invalidateProviderMetadataContinuity } from '../../device-link/providerMetadataContinuity';
import type { InvokeResultPayload } from '@cindy/device-link';
import { readDeviceProviderCatalog } from '../../remote-agent/controller/deviceCatalog';
import { createBotModelRouteApplier, createBotModelRouteReconciler } from '../botModelRouteReconciler';
import { applyScheduledModelSelection, createScheduledModelScope, createScheduledModelSelectionResolver, resolveScheduledModelSelection, type ScheduledModelSelection } from '../scheduledModelSelection';
import { applyScheduledRuntimeModelSelection } from '../scheduledRuntimeModelSelection.js';
import { createScheduledTaskAccounts } from '../scheduledTaskAccounts.js';
import { readSshCodexModelList } from '../../remote-ssh/codex-model-list';
import type { BotModelRoute } from '../../../shared/botModelChain';
import { projectSessionRuntimeControl } from '../sessionRuntimeControl';
import { createSessionRuntimeProjection } from '../sessionRuntimeProjection';
import { assertModelRouteUsableWith, type ModelRouteAdmissionPorts } from '../modelRouteAdmission';
import type { ModelRouteVerdict } from '../../maker-host/model-route-guard';
import type { AgentKind } from '@cindy/maker-core';

vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://qa.invalid' }));
vi.mock('../../maker-host/model-disable-store.js', () => ({
  readModelDisableOverrides: () => ({ disabledModels: {}, disabledProviders: {} }),
}));

function fixture() {
  const saved: ScheduledModelSelection = { agentKind: 'pi', model: 'saved', providerId: 'current', effort: null, fastMode: false };
  const old = JSON.stringify({ ...saved, providerId: 'removed', scopeId: 'old' });
  const state = { chain: [{ harness: 'pi' as const, model: saved.model, providerId: saved.providerId, effort: '' as const, fastMode: false }] as BotModelRoute[],
    current: { ...saved }, hasRuntimeOverride: true, followsCindyDefault: false, scheduledModelBaseline: old as string | null };
  let owner = 'one';
  let activeBot = true;
  let restoreError: Error | null = createIpcError('MODEL_SELECTION_UNAVAILABLE', 'old source unavailable');
  const stage = vi.fn(async (_id: string, route: typeof state.current): Promise<typeof state.current | void> => { state.current = { ...route }; });
  const clear = vi.fn(async (_id: string, expected?: string | null) => {
    if (state.scheduledModelBaseline !== expected) return false;
    state.scheduledModelBaseline = null;
    return true;
  });
  const onApplied = vi.fn(async () => { state.scheduledModelBaseline = null; });
  const applier = createBotModelRouteApplier({ stage, isIdle: () => true,
    applyPendingSwitch: async () => {}, hasPendingSwitch: () => false, onApplied });
  const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => owner,
    read: async () => activeBot ? state : null, apply: applier, onSelectionAccepted: clear });
  const write = vi.fn(async () => { throw new Error('normal restore must not write the old route after recovery'); });
  const recover = vi.fn((id: string, baseline: string) => reconcile.recoverUnavailableBaseline(id, baseline));
  const scope = createScheduledModelScope({ createId: () => 'new', ownerEpoch: () => owner, isBusy: () => false,
    read: async () => ({ profile: state.current, baseline: state.scheduledModelBaseline }), write,
    apply: async (_id, route) => { if (restoreError) throw restoreError; state.current = { ...route }; },
    recoverUnavailableBaseline: recover });
  return { old, state, saved, scope, reconcile, stage, clear, recover, write, onApplied,
    setError: (error: Error | null) => { restoreError = error; },
    changeOwner: () => { owner = 'two'; }, disableBot: () => { activeBot = false; } };
}

describe('automatic companion baseline recovery', () => {
  it('accepts saved settings even when they equal the current route, then permits repeated input', async () => {
    const h = fixture();
    let dispatches = 0;
    for (let i = 0; i < 3; i++) {
      await h.scope.restore('bot');
      await h.reconcile('bot', true);
      dispatches++;
    }
    expect(dispatches).toBe(3);
    expect(h.stage).toHaveBeenCalledTimes(1);
    expect(h.state.scheduledModelBaseline).toBeNull();
    expect(h.state.current).toEqual(h.saved);
    expect(h.clear).toHaveBeenCalledWith('bot', h.old);
    expect(h.onApplied).not.toHaveBeenCalled();
    expect(h.write).not.toHaveBeenCalled();
  });
  it('dispatches after the ordinary switch rebinds the saved provider', async () => {
    const h = fixture();
    h.stage.mockImplementation(async (_id, route) => {
      const resolved = { ...route, providerId: 'xai' };
      h.state.current = resolved;
      return resolved;
    });
    await h.scope.restore('bot');
    expect(h.state.current.providerId).toBe('xai');
    expect(h.state.scheduledModelBaseline).toBeNull();
    expect(h.clear).toHaveBeenCalledWith('bot', h.old);
  });
  it.each(['local-group', 'remote-group', 'wrong-group', 'wrong-owner', 'stale-binding', 'wrong-model', 'wrong-harness'] as const)(
    'checks the committed group member before retiring a baseline: %s', async (outcome) => {
      const h = fixture();
      const groupDeviceId = outcome === 'local-group' ? null : 'group-owner';
      const route = { ...h.saved, providerId: 'group-entry', agentDeviceId: groupDeviceId };
      h.state.chain = [{ ...h.state.chain[0]!, providerId: route.providerId, agentDeviceId: groupDeviceId }];
      let pending = false;
      const applier = createBotModelRouteApplier({
        stage: async () => { pending = true; return route; }, isIdle: () => true,
        applyPendingSwitch: async () => {
          h.state.current = { ...h.saved, providerId: 'member-provider', agentDeviceId: 'member-device',
            ...(outcome === 'wrong-model' ? { model: 'unrelated' } : {}),
            ...(outcome === 'wrong-harness' ? { agentKind: 'codex' as const } : {}) };
          pending = false;
        },
        hasPendingSwitch: () => pending, onApplied: h.onApplied,
      });
      const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => 'one', read: async () => h.state,
        apply: applier, onSelectionAccepted: h.clear,
        readAppliedGroup: async () => outcome === 'stale-binding' ? null : ({
          providerId: outcome === 'wrong-group' ? 'another-group' : route.providerId,
          groupDeviceId: outcome === 'wrong-owner' ? 'another-owner' : groupDeviceId,
        }),
      });
      if (outcome === 'local-group' || outcome === 'remote-group') {
        await expect(reconcile.recoverUnavailableBaseline('bot', h.old)).resolves.toBe(true);
        expect(h.state.scheduledModelBaseline).toBeNull();
        expect(h.state.current.providerId).toBe('member-provider');
      } else {
        await expect(reconcile.recoverUnavailableBaseline('bot', h.old)).rejects.toThrow('did not become ready');
        expect(h.state.scheduledModelBaseline).toBe(h.old);
        expect(h.clear).not.toHaveBeenCalled();
      }
    });
  it.each([false, true])('preserves a later runtime fallback after recovery (default=%s)', async (followsCindyDefault) => {
    const h = fixture();
    h.state.followsCindyDefault = followsCindyDefault;
    await h.scope.restore('bot');
    h.state.current = { ...h.saved, model: 'working-fallback' };
    await h.reconcile('bot', true);
    await h.reconcile('bot', true);
    expect(h.stage).toHaveBeenCalledTimes(1);
    expect(h.state.current.model).toBe('working-fallback');
    expect(await h.reconcile.preview('bot')).toEqual(h.state.current);
  });
  it('keeps recovery state when the configuration source changes during application', async () => {
    const h = fixture();
    h.stage.mockImplementation(async (_id, route) => {
      h.state.current = { ...route };
      h.state.followsCindyDefault = true;
    });
    await expect(h.scope.restore('bot')).rejects.toThrow('changed');
    expect(h.clear).not.toHaveBeenCalled();
    expect(h.state.scheduledModelBaseline).toBe(h.old);
  });
  it('retains recovery state when the resolved provider does not land', async () => {
    const h = fixture();
    h.stage.mockImplementation(async (_id, route) => ({ ...route, providerId: 'xai' }));
    await expect(h.scope.restore('bot')).rejects.toThrow('did not become ready');
    expect(h.clear).not.toHaveBeenCalled();
    expect(h.state.scheduledModelBaseline).toBe(h.old);
  });
  it('keeps the old record if the saved route also fails', async () => {
    const h = fixture();
    h.stage.mockRejectedValue(new Error('saved route unavailable'));
    await expect(h.scope.restore('bot')).rejects.toThrow('saved route unavailable');
    expect(h.state.scheduledModelBaseline).toBe(h.old);
    expect(h.clear).not.toHaveBeenCalled();
  });
  it('does not consume state when the final compare-and-set loses', async () => {
    const h = fixture();
    h.clear.mockResolvedValue(false);
    await expect(h.scope.restore('bot')).rejects.toThrow('changed');
    expect(h.state.scheduledModelBaseline).toBe(h.old);
  });
  it('keeps recovery state when a switch returns without landing the saved route', async () => {
    const h = fixture();
    h.state.current = { ...h.saved, model: 'temporary-automation' };
    h.stage.mockResolvedValue(undefined);
    await expect(h.scope.restore('bot')).rejects.toThrow('did not become ready');
    expect(h.clear).not.toHaveBeenCalled();
    expect(h.state.scheduledModelBaseline).toBe(h.old);
  });
  it.each(['REMOTE_AGENT_DEVICE_UNREACHABLE', 'REMOTE_AGENT_SHARE_UNAVAILABLE', 'PRECONDITION_FAILED', 'INVALID_PARAMS', 'HARNESS_SWITCH_NOT_READY'] as const)(
    'does not replace a choice after %s', async (code) => {
      const h = fixture();
      const error = createIpcError(code, 'temporary or unrelated failure');
      h.setError(error);
      await expect(h.scope.restore('bot')).rejects.toBe(error);
      expect(h.recover).not.toHaveBeenCalled();
      expect(h.state.scheduledModelBaseline).toBe(h.old);
    });
  it('preserves the original error for an ordinary or inactive companion task', async () => {
    const h = fixture();
    h.disableBot();
    await expect(h.scope.restore('ordinary')).rejects.toThrow('old source unavailable');
    expect(h.stage).not.toHaveBeenCalled();
    expect(h.state.scheduledModelBaseline).toBe(h.old);
  });
  it('does not consume a newer scope created during validation', async () => {
    const h = fixture();
    const newer = h.old.replace('old', 'new');
    h.stage.mockImplementation(async () => { h.state.scheduledModelBaseline = newer; });
    await expect(h.scope.restore('bot')).rejects.toThrow('changed');
    expect(h.state.scheduledModelBaseline).toBe(newer);
    expect(h.clear).not.toHaveBeenCalled();
  });
  it('does not clear state after an account change', async () => {
    const h = fixture();
    h.stage.mockImplementation(async () => { h.changeOwner(); });
    await expect(h.scope.restore('bot')).rejects.toThrow('owner changed');
    expect(h.clear).not.toHaveBeenCalled();
    expect(h.state.scheduledModelBaseline).toBe(h.old);
  });
  it('does not consume a newer saved configuration during application', async () => {
    const h = fixture();
    h.stage.mockImplementation(async () => {
      h.state.chain = [{ ...h.state.chain[0]!, model: 'newer' }];
      h.reconcile.invalidate('bot');
    });
    await expect(h.scope.restore('bot')).rejects.toThrow('changed');
    expect(h.clear).not.toHaveBeenCalled();
    expect(h.state.scheduledModelBaseline).toBe(h.old);
  });
  it('retains a record while the saved runtime switch is still pending', async () => {
    const h = fixture();
    const pendingApply = createBotModelRouteApplier({ stage: h.stage, isIdle: () => false,
      hasPendingSwitch: () => true, applyPendingSwitch: async () => {}, onApplied: h.onApplied });
    const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => 'one', read: async () => h.state,
      apply: pendingApply, onSelectionAccepted: h.clear });
    await expect(reconcile.recoverUnavailableBaseline('bot', h.old)).rejects.toThrow('pending');
    expect(h.state.scheduledModelBaseline).toBe(h.old);
    expect(h.clear).not.toHaveBeenCalled();
  });
  it('leaves explicit saves and mismatched scheduled cleanup to their existing paths', async () => {
    const h = fixture();
    await h.scope.restore('bot', 'other-scope');
    h.state.scheduledModelBaseline = JSON.stringify({ ...JSON.parse(h.old), pendingBotProfileVersion: 'v2' });
    await h.scope.restore('bot');
    expect(h.recover).not.toHaveBeenCalled();
    expect(h.stage).not.toHaveBeenCalled();
  });
});

const register = ts.createSourceFile('register.ts', readFileSync(new URL('../register.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
function registeredFunction(name: string, deps: Record<string, unknown>) {
  let declaration: ts.FunctionDeclaration | ts.ArrowFunction | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAssignment(node) && node.name.getText(register) === name && ts.isArrowFunction(node.initializer)) declaration = node.initializer;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) declaration = node;
    if (ts.isVariableDeclaration(node) && node.name.getText(register) === name && node.initializer && ts.isArrowFunction(node.initializer)) declaration = node.initializer;
    ts.forEachChild(node, visit);
  };
  visit(register);
  if (!declaration) throw new Error('Production function missing: ' + name);
  const js = ts.transpileModule('return (' + declaration.getText(register) + ');', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(deps), js)(...Object.values(deps));
}
it.each(['same-harness', 'same-harness-staged', 'cross-harness', 'back-to-task-device'] as const)('returns the validated provider from %s production staging', async (path) => {
  const route = { agentDeviceId: null, agentKind: 'pi', model: 'saved', providerId: 'gateway', effort: null, fastMode: false };
  const apply = vi.fn(async () => path === 'same-harness-staged'
    ? { deferred: true, superseded: false, pendingUntilSend: true } : { effectiveProviderId: 'xai' });
  const switchAgent = vi.fn(async () => ({ switched: false, agentKind: 'pi', model: 'saved', engineReady: true }));
  const stage = registeredFunction('stageSessionRouteSelection', {
    readSessionAgentDeviceId: async () => path === 'back-to-task-device' ? 'other-device' : null,
    performSessionAgentSwitch: switchAgent, agentSwitchDeps: {},
    agentSwitchPending: { get: () => ({ targetAgentKind: 'pi', model: 'saved', providerId: 'xai' }) },
    applyWithVerifiedModelWindow: (run: () => unknown) => run(), applySessionRuntimeSelection: apply,
  });
  const sameHarness = path === 'same-harness' || path === 'same-harness-staged';
  await expect(stage('bot', route, sameHarness ? 'pi' : 'codex')).resolves.toMatchObject({
    agentKind: 'pi', model: 'saved', providerId: 'xai',
  });
  expect(apply).toHaveBeenCalledTimes(sameHarness ? 1 : 0);
  if (sameHarness) {
    expect(apply).toHaveBeenLastCalledWith('bot', 'saved', 'gateway', expect.anything(), expect.not.objectContaining({
      preserveModelGroupBinding: true,
    }));
  } else {
    expect(switchAgent).toHaveBeenLastCalledWith({}, expect.not.objectContaining({
      preserveModelGroupBinding: true,
    }));
  }
  if (path === 'back-to-task-device') {
    expect(switchAgent).toHaveBeenCalledWith({}, expect.objectContaining({ agentDeviceId: null }));
  }
  await stage('bot', route, sameHarness ? 'pi' : 'codex', undefined, { preserveModelGroupBinding: true });
  if (sameHarness) {
    expect(apply).toHaveBeenLastCalledWith('bot', 'saved', 'gateway', expect.anything(), expect.objectContaining({
      configStaged: true, preserveModelGroupBinding: true,
    }));
  } else {
    expect(switchAgent).toHaveBeenLastCalledWith({}, expect.objectContaining({
      configStaged: true, preserveModelGroupBinding: true,
    }));
  }
});
it.each(['claude-code', 'codex', 'pi'] as const)('restores all projected axes after recovering a legacy baseline to %s', (agentKind) => {
  const { projectScheduledPreferences: project } = createSessionRuntimeProjection({ broadcastSessionPatched: () => {} });
  const baseline = { agentKind: 'codex' as const, model: 'old', providerId: 'removed', effort: null, fastMode: false };
  const saved = { ...baseline, scopeId: 'projection-scope' };
  const legacy = project('projection-test', saved);
  expect(legacy.runtimeBaselineRecoveryPending).toBe(true);
  expect(legacy.runtimeEffective).toEqual(baseline);
  expect(project('projection-test', { ...saved, pendingBotProfileVersion: 2 }).runtimeBaselineRecoveryPending).toBe(false);
  const recovered = { ...baseline, agentKind, model: 'saved-model', providerId: 'saved' };
  const cleared = { ...legacy, ...projectSessionRuntimeControl('projection-test', recovered) };
  expect(cleared.runtimeBaselineRecoveryPending).toBe(false);
  expect(cleared.agentKind).toBe(agentKind === 'claude-code' ? 'cc' : agentKind);
  expect(cleared.runtimeEffective).toEqual(recovered);
});
describe('SSH baseline restoration through production profile application', () => {
  it.each(['valid-remote-only', 'absent-on-host', 'host-offline', 'payment-required'] as const)('%s uses the SSH catalog before deciding recovery', async (outcome) => {
    const saved: ScheduledModelSelection = { agentKind: 'codex', model: 'profile-model', providerId: 'openai', effort: 'low', fastMode: false };
    const frozen = { ...saved, model: 'remote-override', effort: 'high' as const, fastMode: true };
    const original = JSON.stringify({ ...frozen, scopeId: 'ssh-run' });
    let baseline: string | null = original;
    let applied: ScheduledModelSelection | undefined;
    const views = [{ id: 'openai', connected: true, agents: ['codex'], source: 'user', routing: { codex: {} }, models: { codex: [{
      id: outcome === 'absent-on-host' ? 'profile-model' : frozen.model,
      efforts: ['low', 'high'], defaultEffort: 'low', supportsFastMode: true,
      ...(outcome === 'payment-required' ? { availability: 'requires_payment' as const } : {}),
    }] } }] as ProviderView[];
    const ssh = vi.fn(async () => {
      if (outcome === 'host-offline') throw new Error('SSH connection closed');
      return views;
    });
    const local = vi.fn(async () => { throw createIpcError('MODEL_SELECTION_UNAVAILABLE', 'not in local catalog'); });
    const resolveScheduledExecutionSelection = registeredFunction('resolveScheduledExecutionSelection', {
      getSessionRowSnapshotStrict: async () => ({ providerId: 'openai', agentKind: 'codex',
        remoteHostId: 'ssh-builder', agentDeviceId: 'stale-device' }),
      dbToMakerEngineKind: (kind: string) => kind,
    });
    const apply = registeredFunction('applyScheduledProfile', {
      resolveScheduledExecutionSelection,
      applyScheduledModelSelection, createScheduledModelSelectionResolver, resolveScheduledModelSelection,
      readSshCodexModelList, listSshCodexProviders: ssh,
      agentSwitchDeps: { getSessionRow: async () => ({ agentKind: 'codex', status: 'active', remoteHostId: 'ssh-builder', agentDeviceId: 'stale-device' }) },
      parseScheduledModelBaseline,
      makerToDbEngineKind,
      isPluginEngineKind,
      readDesktopModelGroupTaskAccount: () => undefined,
      switchScheduledTaskAccount: () => undefined,
      assertScheduledTaskAccountAvailable: () => {},
      recordScheduledTaskAccountBeforeMove: async () => {},
      dbToMakerEngineKind: (kind: string) => kind,
      isSessionInTurn: () => false, maker: { getSession: () => undefined },
      readUsableAgentDeviceProviders: vi.fn(() => { throw new Error('must not query another computer'); }),
      assertModelRouteUsable: local, resolveScheduledModelSelectionLive: local,
      applySessionRuntimeSelection: async (_id: string, model: string, providerId: string, axes: Pick<ScheduledModelSelection, 'effort' | 'fastMode'>) => {
        applied = { ...frozen, model, providerId, ...axes };
        return {};
      },
      applyScheduledRuntimeModelSelection,
    });
    const recover = vi.fn(async () => { applied = saved; baseline = null; return true; });
    const scope = createScheduledModelScope({
      createId: () => 'new', isBusy: () => false,
      read: async () => ({ profile: saved, baseline }),
      write: async () => { baseline = null; },
      apply: async (id, route) => { await apply(id, route); },
      recoverUnavailableBaseline: recover,
    });
    if (outcome === 'payment-required') {
      await expect(scope.restore('ssh-bot')).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
      expect(baseline).toBe(original);
      expect(applied).toBeUndefined();
      expect(recover).not.toHaveBeenCalled();
    } else if (outcome === 'host-offline') {
      await expect(scope.restore('ssh-bot')).rejects.toMatchObject({ code: 'SSH_EXEC_FAILED' });
      expect(baseline).toBe(original);
      expect(applied).toBeUndefined();
      expect(recover).not.toHaveBeenCalled();
    } else {
      await scope.restore('ssh-bot');
      expect(baseline).toBeNull();
      if (outcome === 'valid-remote-only') {
        expect(applied).toEqual(frozen);
        expect(recover).not.toHaveBeenCalled();
      } else {
        expect(recover).toHaveBeenCalledWith('ssh-bot', original);
      }
    }
    expect(ssh).toHaveBeenCalledWith('ssh-builder');
    expect(local).not.toHaveBeenCalled();
  });

  it.each(['switch-back-from-acp', 'same-engine-after-intermediate-switch'] as const)(
    'restores saved permissionMode via production applyScheduledProfile (%s)',
    async (mode) => {
      let currentAgentKind = mode === 'switch-back-from-acp' ? 'acp' : 'cc';
      let currentPermissionMode = 'default';
      const setPermissionMode = vi.fn(async (next: string) => { live.stablePermissionModeState = { mode: next }; });
      const live = {
        isTurnRunning: () => false,
        stablePermissionModeState: { mode: 'default' },
        setPermissionMode,
        setPlanMode: vi.fn(async () => {}),
      };
      const persistSessionFields = vi.fn(async (_id: string, patch: { permissionMode?: string }) => {
        if (patch.permissionMode) currentPermissionMode = patch.permissionMode;
      });
      const performSessionAgentSwitch = vi.fn(async (_deps: unknown, params: { permissionMode?: string }) => {
        currentAgentKind = 'cc';
        if (params.permissionMode) {
          currentPermissionMode = params.permissionMode;
          live.stablePermissionModeState = { mode: params.permissionMode };
        }
        return { switched: true, agentKind: 'claude-code', model: 'claude-sonnet-4-6', engineReady: true };
      });
      const baseline: ScheduledModelSelection = {
        agentKind: 'claude-code',
        agentDeviceId: null,
        model: 'claude-sonnet-4-6',
        providerId: 'anthropic',
        effort: 'high',
        fastMode: false,
        permissionMode: 'acceptEdits',
      };
      const apply = registeredFunction('applyScheduledProfile', {
        resolveScheduledExecutionSelection: async (_id: string, route: ScheduledModelSelection) => route,
        applyScheduledModelSelection,
        createScheduledModelSelectionResolver,
        readSshCodexModelList,
        listSshCodexProviders: vi.fn(),
        agentSwitchDeps: {
          getSessionRow: async () => ({
            agentKind: currentAgentKind,
            providerId: currentAgentKind === 'acp' ? 'acp-plugin:agy:agy' : 'anthropic',
            permissionMode: currentPermissionMode,
            status: 'active',
            source: 'desktop',
            remoteHostId: null,
            agentDeviceId: null,
          }),
        },
        dbToMakerEngineKind: (kind: string) => (kind === 'cc' ? 'claude-code' : kind),
        parseScheduledModelBaseline,
        makerToDbEngineKind,
        isPluginEngineKind,
        readDesktopModelGroupTaskAccount: () => undefined,
        switchScheduledTaskAccount: () => undefined,
        assertScheduledTaskAccountAvailable: () => {},
        recordScheduledTaskAccountBeforeMove: async () => {},
        isSessionInTurn: () => false,
        maker: { getSession: () => live },
        readUsableAgentDeviceProviders: vi.fn(),
        assertModelRouteUsable: async () => undefined,
        shouldApplyExclusiveProviderRerouteLive: () => false,
        resolveScheduledModelSelectionLive: async (route: ScheduledModelSelection) => route,
        admitPluginEngineSwitchTarget: vi.fn(),
        listPluginEngineViews: () => [],
        isScheduledBaselinePermissionMode: (v: unknown) => typeof v === 'string',
        getDbClient: () => ({
          drizzle: {
            select: () => ({
              from: () => ({
                where: () => ({
                  limit: async () => [{ planMode: false }],
                }),
              }),
            }),
          },
        }),
        sessions: { planModeEnabled: 'plan_mode_enabled', id: 'id' },
        eq: () => true,
        performSessionAgentSwitch,
        persistSessionFields,
        applySessionRuntimeSelection: async () => ({ deferred: false, superseded: false }),
        applyScheduledRuntimeModelSelection,
      });

      await apply('task-1', baseline);
      expect(currentPermissionMode).toBe('acceptEdits');
      expect(live.stablePermissionModeState.mode).toBe('acceptEdits');
      if (mode === 'switch-back-from-acp') {
        expect(performSessionAgentSwitch).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ targetAgentKind: 'claude-code', permissionMode: 'acceptEdits' }),
        );
        expect(persistSessionFields).not.toHaveBeenCalled();
      } else {
        expect(performSessionAgentSwitch).not.toHaveBeenCalled();
        expect(setPermissionMode).toHaveBeenCalledWith('acceptEdits');
        expect(persistSessionFields).toHaveBeenCalledWith('task-1', { permissionMode: 'acceptEdits' });
      }
    },
  );

  it.each([
    ['same-provider-originally-pinned', { initialAgent: 'codex' as const, initialProvider: 'openai', initialAccounts: { openai: 'acc-original' }, scheduledAgent: 'codex' as const, scheduledProvider: 'openai', scheduledAccounts: ['acc-worker-1', 'acc-worker-2'], expectedRestored: { openai: 'acc-original' } }],
    ['same-provider-originally-unpinned', { initialAgent: 'codex' as const, initialProvider: 'openai', initialAccounts: {}, scheduledAgent: 'codex' as const, scheduledProvider: 'openai', scheduledAccounts: ['acc-worker-1', 'acc-worker-2'], expectedRestored: {} }],
    ['cross-provider-originally-unpinned', { initialAgent: 'claude-code' as const, initialProvider: 'anthropic', initialAccounts: {}, scheduledAgent: 'codex' as const, scheduledProvider: 'openai', scheduledAccounts: ['acc-worker-1'], expectedRestored: {} }],
    ['cross-provider-originally-pinned', { initialAgent: 'claude-code' as const, initialProvider: 'anthropic', initialAccounts: { anthropic: 'claude-orig', openai: 'openai-orig' }, scheduledAgent: 'codex' as const, scheduledProvider: 'openai', scheduledAccounts: ['acc-worker-1'], expectedRestored: { anthropic: 'claude-orig', openai: 'openai-orig' } }],
  ] as const)(
    'records and restores scheduled local accountId pins via production helpers (%s)',
    async (_label, scenario) => {
      const boundAccounts = new Map<string, string>(Object.entries(scenario.initialAccounts));
      const removedAccounts = new Set<string>();
      let currentAgentKind = makerToDbEngineKind(scenario.initialAgent);
      let currentProviderId: string = scenario.initialProvider;
      let baseline: string | null = null;
      const slotFor = (providerId: string | null | undefined) => {
        if (!providerId) return null;
        if (providerId.startsWith('openai')) return 'sub:openai';
        if (providerId.startsWith('anthropic')) return 'sub:anthropic';
        return null;
      };
      const readDesktopModelGroupTaskAccount = (_sid: string, providerId: string) => boundAccounts.get(providerId);
      const pinRoutedLocalAccount = vi.fn(async (_sid: string, providerId: string, accountId?: string) => {
        if (!accountId || removedAccounts.has(accountId)) return false;
        boundAccounts.set(providerId, accountId);
        return true;
      });
      const unpinRoutedLocalAccount = vi.fn(async (_sid: string, providerId: string) => {
        boundAccounts.delete(providerId);
      });
      const getDbClient = () => ({
        exec: async (_sql: string, params: unknown[]) => {
          const [nextBaseline, _id, expectedBaseline] = params as [string, string, string];
          if (baseline !== expectedBaseline) return { changes: 0 };
          baseline = nextBaseline;
          return { changes: 1 };
        },
        drizzle: {
          select: (cols: Record<string, unknown>) => ({
            from: () => ({
              where: () => ({
                limit: async () => {
                  if ('planMode' in cols) return [{ planMode: false }];
                  if ('baseline' in cols) return [{ baseline }];
                  return [{ providerId: currentProviderId, agentDeviceId: null }];
                },
              }),
            }),
          }),
        },
      });
      const sessions = {
        planModeEnabled: 'plan_mode_enabled',
        scheduledModelBaseline: 'scheduled_model_baseline',
        providerId: 'provider_id',
        agentDeviceId: 'agent_device_id',
        id: 'id',
      };
      const eq = () => true;
      const {
        resolveRestoreProfile: resolveScheduledBaselineRestoreProfile,
        restore: restoreScheduledPriorTaskAccounts,
        switchTo: switchScheduledTaskAccount,
        assertAvailable: assertScheduledTaskAccountAvailable,
        recordBeforeMove: recordScheduledTaskAccountBeforeMove,
        removedAccount: removedScheduledTaskAccount,
      } = createScheduledTaskAccounts({
        offers: (_providerId, accountId) => !removedAccounts.has(accountId),
        boundThrough: (_sessionId, providerId) => providerId,
        isGrouped: () => false,
        getDb: getDbClient as never,
        readTaskAccount: readDesktopModelGroupTaskAccount,
        slotOf: slotFor,
        pin: pinRoutedLocalAccount,
        unpin: unpinRoutedLocalAccount,
      });
      const performSessionAgentSwitch = vi.fn(async (_deps: unknown, params: {
        targetAgentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
        providerId?: string | null;
        localSubscriptionAccount?: NonNullable<ReturnType<typeof switchScheduledTaskAccount>>;
      }) => {
        params.localSubscriptionAccount?.validate();
        await params.localSubscriptionAccount?.prepare();
        currentAgentKind = makerToDbEngineKind(params.targetAgentKind);
        if (params.providerId) currentProviderId = params.providerId;
        await params.localSubscriptionAccount?.commit();
        return { switched: true, agentKind: params.targetAgentKind, model: 'gpt-6.2-sol', engineReady: true };
      });
      const apply = registeredFunction('applyScheduledProfile', {
        resolveScheduledExecutionSelection: async (_id: string, route: ScheduledModelSelection) => route,
        applyScheduledModelSelection,
        createScheduledModelSelectionResolver,
        readSshCodexModelList,
        listSshCodexProviders: vi.fn(),
        agentSwitchDeps: {
          getSessionRow: async () => ({
            agentKind: currentAgentKind,
            providerId: currentProviderId,
            permissionMode: 'default',
            status: 'active',
            source: 'desktop',
            remoteHostId: null,
            agentDeviceId: null,
            scheduledModelBaseline: baseline,
          }),
        },
        dbToMakerEngineKind: (kind: string) => (kind === 'cc' ? 'claude-code' : kind),
        parseScheduledModelBaseline,
        makerToDbEngineKind,
        isPluginEngineKind,
        readDesktopModelGroupTaskAccount,
        switchScheduledTaskAccount,
        assertScheduledTaskAccountAvailable,
        recordScheduledTaskAccountBeforeMove,
        isSessionInTurn: () => false,
        maker: { getSession: () => undefined },
        readUsableAgentDeviceProviders: vi.fn(),
        assertModelRouteUsable: async () => undefined,
        shouldApplyExclusiveProviderRerouteLive: () => false,
        resolveScheduledModelSelectionLive: async (route: ScheduledModelSelection) => route,
        admitPluginEngineSwitchTarget: vi.fn(),
        listPluginEngineViews: () => [],
        isScheduledBaselinePermissionMode: (v: unknown) => typeof v === 'string',
        getDbClient,
        sessions,
        eq,
        performSessionAgentSwitch,
        persistSessionFields: vi.fn(async () => {}),
        applySessionRuntimeSelection: async () => ({ deferred: false, superseded: false }),
        applyScheduledRuntimeModelSelection,
      });

      const scope = createScheduledModelScope({
        createId: () => 'acc-scope',
        isBusy: () => false,
        read: async () => ({
          profile: {
            agentKind: scenario.initialAgent,
            agentDeviceId: null,
            model: scenario.initialAgent === 'codex' ? 'gpt-6.3-astra' : 'claude-opus-5-5',
            providerId: scenario.initialProvider,
            effort: 'high',
            fastMode: false,
          },
          baseline,
        }),
        write: async (_id, nextBaseline) => {
          baseline = nextBaseline ? JSON.stringify(nextBaseline) : null;
        },
        removedAccount: removedScheduledTaskAccount,
        resolveRestoreProfile: resolveScheduledBaselineRestoreProfile,
        apply: async (id, route) => apply(id, route, undefined, undefined, { restoring: true }),
        restorePriorTaskAccounts: restoreScheduledPriorTaskAccounts,
      });

      await scope.begin('task-acc');
      expect(parseScheduledModelBaseline(baseline)?.priorTaskAccounts).toBeUndefined();

      for (const accountId of scenario.scheduledAccounts) {
        await apply('task-acc', {
          agentKind: scenario.scheduledAgent,
          agentDeviceId: null,
          model: 'gpt-6.2-sol',
          providerId: scenario.scheduledProvider,
          accountId,
          effort: 'medium',
          fastMode: false,
        });
        expect(boundAccounts.get(scenario.scheduledProvider)).toBe(accountId);
      }

      const expectedPrior = Object.hasOwn(scenario.initialAccounts, scenario.scheduledProvider)
        ? (scenario.initialAccounts as Record<string, string>)[scenario.scheduledProvider]
        : null;
      const ownPrior = (scenario.initialAccounts as Record<string, string>)[scenario.initialProvider];
      expect(parseScheduledModelBaseline(baseline)?.priorTaskAccounts).toEqual({
        ...(ownPrior ? { [scenario.initialProvider]: ownPrior } : {}),
        [scenario.scheduledProvider]: expectedPrior,
      });

      const swapped = [baseline, currentProviderId, Object.fromEntries(boundAccounts)];
      const lastAccount = scenario.scheduledAccounts.at(-1)!;
      removedAccounts.add(lastAccount);
      await expect(apply('task-acc', {
        agentKind: scenario.scheduledAgent, agentDeviceId: null, model: 'gpt-6.2-sol',
        providerId: scenario.scheduledProvider, accountId: lastAccount, effort: 'medium', fastMode: false,
      })).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
      const ownAccount = (scenario.initialAccounts as Record<string, string>)[scenario.initialProvider];
      if (ownAccount) {
        removedAccounts.add(ownAccount);
        await expect(scope.restoreBeforeSend('task-acc')).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
      }
      expect([baseline, currentProviderId, Object.fromEntries(boundAccounts)]).toEqual(swapped);
      removedAccounts.clear();

      await scope.restore('task-acc');
      expect(baseline).toBeNull();
      expect(currentProviderId).toBe(scenario.initialProvider);
      expect(Object.fromEntries(boundAccounts)).toEqual(scenario.expectedRestored);
    },
  );
});
it.each([
  ['requires_payment', 'source'], ['requires_payment', null], ['retired', 'source'],
] as const)('keeps remote payment failures distinct from obsolete models: %s / %s', async (reason, providerId) => {
  const saved: ScheduledModelSelection = { agentKind: 'pi', model: 'old-model', providerId, effort: null, fastMode: false };
  const original = JSON.stringify({ ...saved, agentDeviceId: 'execution-pc', scopeId: 'run' });
  let baseline: string | null = original;
  const views = [{ id: 'source', connected: true, source: 'user', agents: ['pi'], routing: { pi: {} },
    models: { pi: [{ id: saved.model, ...(reason === 'requires_payment'
      ? { availability: reason } : { status: reason }) }] } }] as ProviderView[];
  const recover = vi.fn(async () => { baseline = null; return true; });
  const applyModel = vi.fn();
  const resolve = createScheduledModelSelectionResolver({
    readRemoteProviders: async () => {
      expect(await checkDeviceRoute(async () => views, 'pi', saved.providerId, saved.model)).toBeNull();
      return views;
    },
    readSshCodexProviders: async () => { throw new Error('unexpected SSH read'); },
    resolveLocalSelection: async () => { throw new Error('unexpected local read'); },
  });
  const scope = createScheduledModelScope({ createId: () => 'new', isBusy: () => false,
    read: async () => ({ profile: saved, baseline }), write: async () => { baseline = null; },
    apply: async (_id, selection) => { await applyScheduledModelSelection(selection, {
      getTarget: async () => ({ agentKind: 'pi', status: 'active', agentDeviceId: 'execution-pc' }),
      isBusy: () => false, resolveSelection: resolve, applyModel,
      switchHarness: async () => { throw new Error('unexpected switch'); },
    }); }, recoverUnavailableBaseline: recover,
  });
  if (reason === 'requires_payment') {
    await expect(scope.restore('bot')).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(baseline).toBe(original);
    expect(recover).not.toHaveBeenCalled();
  } else {
    await scope.restore('bot');
    expect(recover).toHaveBeenCalledWith('bot', original);
    expect(baseline).toBeNull();
  }
  expect(applyModel).not.toHaveBeenCalled();
});
describe('production restoration rejection classification', () => {
  const throwIpcError = (code: Parameters<typeof createIpcError>[0], message: string): never => { throw createIpcError(code, message); };
  it.each(['explicit-source-unavailable', 'explicit-source-disabled', 'model-retired', 'payment-required', 'upstream-application-required'])('%s retains ordinary semantics and marks only recoverable restoration failures', async (reason) => {
    const ports: ModelRouteAdmissionPorts = { listSshCodexProviders: vi.fn(),
      verdictForModelRoute: async () => ({ kind: 'reject', reason } as ModelRouteVerdict) };
    const guard = (agent: AgentKind, model: string, providerId: string | null, remoteHostId?: string | null,
      unavailableCode?: 'MODEL_SELECTION_UNAVAILABLE') => assertModelRouteUsableWith(ports, agent, model, providerId, remoteHostId, unavailableCode);
    await expect(guard('pi', 'saved', 'old')).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(guard('pi', 'saved', 'old', undefined, 'MODEL_SELECTION_UNAVAILABLE')).rejects.toMatchObject({
      code: reason === 'payment-required' || reason === 'upstream-application-required'
        ? 'INVALID_PARAMS' : 'MODEL_SELECTION_UNAVAILABLE',
    });
  });
  it('opens the local group task on the selected Pi route after a slow same-account catalog refresh', async () => {
    vi.useFakeTimers();
    const route = { harness: 'pi', providerId: 'custom', model: 'selected', agentDeviceId: 'B' };
    const reply: InvokeResultPayload = { ok: true, result: { providerContinuity: { stale: false, remainingMs: 60000 },
      providers: [{ id: route.providerId, name: 'Custom', agents: ['pi'], connected: true, remoteInvocationEnabled: true,
        models: { pi: [{ id: route.model, defaultEnabled: true }] } }] } };
    let finish!: (value: InvokeResultPayload) => void;
    const request = vi.fn<() => Promise<InvokeResultPayload>>().mockResolvedValueOnce(reply)
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const invoke: Parameters<typeof readDeviceProviderCatalog>[0] = (device, channel, args, options) =>
      invokeProviderMetadataContinuity(device, channel, args, request, undefined, options);
    const openSession = vi.fn(async () => ({ row: { id: 'local-task' } }));
    const log = { warn: vi.fn() };
    const readUsableAgentDeviceCatalog = registeredFunction('readUsableAgentDeviceCatalog', {
      readDeviceProviderCatalog, checkDeviceRoute, remoteBackgroundInvoke: invoke, throwIpcError,
      isDeviceLinkInvoke: () => false, isProviderShareAgentDeviceId: () => false, log,
    });
    const ensure = registeredFunction('ensureGroupAssistantSession', {
      captureSessionOwner: () => () => {}, activeOwnerScopeKey: () => 'A', getSelectedAppDefaultRoute: () => route,
      getGroupAssistantPluginSelection: () => null, getSelectedNewMakerModelGroup: () => null,
      readUsableAgentDeviceCatalog, openSession, getRemoteNewMakerDefaults: () => ({ permissionMode: 'ask' }),
      permissionModeOrAsk: () => 'ask', markGroupCindyTask: vi.fn(), broadcastSessionCreated: vi.fn(), log,
    });
    try {
      await readDeviceProviderCatalog(invoke, 'B');
      const opened = ensure({ title: 'Group', projectDir: '/local/project' });
      await vi.advanceTimersByTimeAsync(2001);
      expect(openSession).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledTimes(2);
      finish(reply);
      expect(await opened).toEqual({ ok: true, sessionId: 'local-task', created: true });
      expect(openSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: expect.objectContaining({
        workspaceKind: 'project', projectDir: '/local/project', workingDir: '/local/project', agentDeviceId: 'B',
        agentKind: 'pi', providerId: 'custom', model: 'selected',
      }) }));
    } finally {
      invalidateProviderMetadataContinuity();
      vi.useRealTimers();
    }
  });

  it.each([
    [true, 'active', 'PRECONDITION_FAILED'], [false, 'active', 'REMOTE_AGENT_MODEL_UNAVAILABLE'],
    [false, 'retired', 'MODEL_SELECTION_UNAVAILABLE'],
    [false, 'provider-disabled', 'MODEL_SELECTION_UNAVAILABLE'],
    [false, 'agent-disabled', 'MODEL_SELECTION_UNAVAILABLE'],
    [false, 'model-disabled', 'MODEL_SELECTION_UNAVAILABLE'],
  ] as const)('restores a disconnected subscription (device-link: %s, route state: %s)', async (deviceLink, state, code) => {
    const providerId = 'mac-subscription';
    const model = 'gpt-6.2-sol';
    const readUsableAgentDeviceCatalog = registeredFunction('readUsableAgentDeviceCatalog', {
      throwIpcError, checkDeviceRoute, readDeviceProviderCatalog,
      isProviderShareAgentDeviceId: () => false, isDeviceLinkInvoke: () => deviceLink, log: { warn: vi.fn() },
      remoteBackgroundInvoke: async () => ({ ok: true, result: { providers: [{
        id: providerId, name: 'Subscription', agents: ['codex'], connected: false,
        remoteInvocationEnabled: true, suspended: state === 'provider-disabled',
        routing: { codex: { disabled: state === 'agent-disabled' } },
        models: { codex: [{ id: model, disabled: state === 'model-disabled', ...(state === 'retired' && { status: 'retired' }) }] },
      }] } }),
    });
    const read = registeredFunction('readUsableAgentDeviceProviders', { readUsableAgentDeviceCatalog });
    await expect(read('device', 'codex', model, providerId, 'MODEL_SELECTION_UNAVAILABLE')).rejects.toMatchObject({
      code, ...(state === 'active' && { message: expect.stringContaining('(mac-subscription) is disconnected') }),
    });
  });
  it.each(['not-offered', 'REMOTE_AGENT_SHARE_REMOVED', 'REMOTE_AGENT_SHARE_PAUSED', 'unreachable', 'REMOTE_AGENT_SHARE_UNAVAILABLE'])(
    'classifies remote %s before IPC downgrade, retaining transient errors', async (rejection) => {
      const readUsableAgentDeviceCatalog = registeredFunction('readUsableAgentDeviceCatalog', {
        throwIpcError, checkDeviceRoute, readDeviceProviderCatalog,
        isProviderShareAgentDeviceId: () => false,
        isDeviceLinkInvoke: () => true, log: { warn: vi.fn() },
        remoteBackgroundInvoke: async () => rejection === 'not-offered'
          ? { ok: true, result: { providers: [] } }
          : { ok: false, error: { message: rejection === 'unreachable' ? 'offline' : '[' + rejection + ']' } },
      });
      const read = registeredFunction('readUsableAgentDeviceProviders', { readUsableAgentDeviceCatalog });
      await expect(read('device', 'pi', 'model', 'old')).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      await expect(read('device', 'pi', 'model', 'old', 'MODEL_SELECTION_UNAVAILABLE')).rejects.toMatchObject({
        code: rejection === 'not-offered' || rejection === 'REMOTE_AGENT_SHARE_REMOVED'
          ? 'MODEL_SELECTION_UNAVAILABLE' : 'PRECONDITION_FAILED',
      });
    });
});
