import { describe, expect, it, vi } from 'vitest';

import {
  effectiveAgentDeviceId,
  intentChangesAgentLocation,
  mobileAgentLabel,
  mobileAgentLabelFromUnknown,
  mobileAgentVendor,
  normalizeSessionAgentSwitchIntent,
  readAgentSwitchLocationTarget,
  resolveAgentLocationPick,
  resolveComposerModelPillCopy,
  sessionAgentKind,
  sessionAgentRunsOnOtherComputer,
  supportsMobileSessionAgentSwitch,
} from '@/session/sessionAgentSwitch';
import {
  isAgentSwitchSuperseded,
  isModelSetSuperseded,
  reconcileFailedAgentSwitch,
  reconcileImmediateAgentSwitch,
  recoverOptimisticControlPatch,
  refreshAuthoritativeSessionModelState,
} from '@/session/sessionModelSwitchControl';
import { createLatestWriteGuard, createPendingWriteTracker } from '@/session/swipeRowRegistry';
import type { MobileAgentCapabilities } from '@/session/agentCapabilities';
import type { RemoteSession } from '@/session/types';

describe('mobile session Agent switch contract', () => {
  it('normalizes only the public pending intent fields', () => {
    expect(normalizeSessionAgentSwitchIntent({
      targetAgentKind: 'codex',
      model: 'gpt-5.5',
      providerId: null,
      effort: 'high',
      fastMode: true,
      preparation: 'failed',
      preparationError: 'target unavailable',
      resumeFallbackRecovery: { handoff: 'must stay on desktop main' },
    })).toEqual({
      targetAgentKind: 'codex',
      model: 'gpt-5.5',
      providerId: null,
      effort: 'high',
      fastMode: true,
      preparation: 'failed',
      preparationError: 'target unavailable',
    });
    expect(normalizeSessionAgentSwitchIntent(null)).toBeNull();
    expect(normalizeSessionAgentSwitchIntent({ targetAgentKind: 'codex', model: '' })).toBeNull();
    expect(normalizeSessionAgentSwitchIntent({
      targetAgentKind: 'gemini', model: 'x', providerId: null,
    })).toBeNull();
    expect(normalizeSessionAgentSwitchIntent({
      targetAgentKind: 'codex', model: 'gpt-5.5',
    })).toEqual({ targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null });
    expect(normalizeSessionAgentSwitchIntent({
      targetAgentKind: 'codex', model: 'gpt-5.5', providerId: 123,
    })).toBeNull();
  });

  it('maps DB Agent kinds and labels consistently', () => {
    expect(sessionAgentKind({ agentKind: 'cc' })).toBe('claude-code');
    expect(sessionAgentKind({ agentKind: 'codex' })).toBe('codex');
    expect(sessionAgentKind({ agentKind: 'pi' })).toBe('pi');
    expect(mobileAgentLabel('claude-code')).toBe('Claude Code');
    expect(mobileAgentLabel('codex')).toBe('Codex');
    expect(mobileAgentLabel('pi')).toBe('Pi');
    expect(mobileAgentLabelFromUnknown('pi')).toBe('Pi');
    expect(mobileAgentVendor('claude-code')).toBe('cc');
    expect(mobileAgentVendor('codex')).toBe('codex');
    expect(mobileAgentVendor('pi')).toBe('pi');
    expect(normalizeSessionAgentSwitchIntent({
      targetAgentKind: 'pi', model: 'gpt-5.5', providerId: 'openai',
    })).toEqual({ targetAgentKind: 'pi', model: 'gpt-5.5', providerId: 'openai' });
  });

  it('requires host capability, allows Orca, and excludes SSH sessions', () => {
    const supported: MobileAgentCapabilities = {
      availableModels: [],
      effortLevels: [],
      permissionModes: [],
      hasFastMode: false,
      planModeSupported: false,
      supportsSessionAgentSwitch: true,
    };
    expect(supportsMobileSessionAgentSwitch({ remoteHostId: null, orcaRole: null }, supported)).toBe(true);
    expect(supportsMobileSessionAgentSwitch({ remoteHostId: 'ssh-1', orcaRole: null }, supported)).toBe(false);
    expect(supportsMobileSessionAgentSwitch({ remoteHostId: null, orcaRole: 'lead' }, supported)).toBe(true);
    expect(supportsMobileSessionAgentSwitch({ remoteHostId: null, orcaRole: 'worker' }, supported)).toBe(true);
    expect(supportsMobileSessionAgentSwitch(
      { remoteHostId: null, orcaRole: null },
      { ...supported, supportsSessionAgentSwitch: false },
    )).toBe(false);
    expect(supportsMobileSessionAgentSwitch({ remoteHostId: null, orcaRole: null }, null)).toBe(false);
  });
});

describe('remote Agent location (Agent runs on another computer)', () => {
  const remoteSession = { agentDeviceId: 'device-office-pc' };
  const localSession = { agentDeviceId: null };
  const intentTo = (agentDeviceId: string | null) => ({
    targetAgentKind: 'claude-code' as const, model: 'm', providerId: null, agentDeviceId,
  });

  it('keeps the optional agentDeviceId of a pending intent', () => {
    expect(normalizeSessionAgentSwitchIntent({
      targetAgentKind: 'claude-code',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
      agentDeviceId: null,
    })).toEqual({
      targetAgentKind: 'claude-code',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
      agentDeviceId: null,
    });
    expect(normalizeSessionAgentSwitchIntent({
      targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null, agentDeviceId: 'device-office-pc',
    })).toEqual({
      targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null, agentDeviceId: 'device-office-pc',
    });
    expect(normalizeSessionAgentSwitchIntent({
      targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null,
    })).not.toHaveProperty('agentDeviceId');
    expect(normalizeSessionAgentSwitchIntent({
      targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null, agentDeviceId: 42,
    })).toBeNull();
    expect(normalizeSessionAgentSwitchIntent({
      targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null, agentDeviceId: '',
    })).toBeNull();
  });

  it('tells where the Agent runs now and for the next message', () => {
    expect(sessionAgentRunsOnOtherComputer(remoteSession)).toBe(true);
    expect(sessionAgentRunsOnOtherComputer({ agentDeviceId: null })).toBe(false);
    expect(sessionAgentRunsOnOtherComputer({ agentDeviceId: '' })).toBe(false);
    expect(sessionAgentRunsOnOtherComputer({})).toBe(false);
    expect(sessionAgentRunsOnOtherComputer(null)).toBe(false);
    expect(intentChangesAgentLocation(intentTo(null))).toBe(true);
    expect(intentChangesAgentLocation(intentTo('device-studio-mac'))).toBe(true);
    expect(intentChangesAgentLocation({ targetAgentKind: 'codex', model: 'm', providerId: null })).toBe(false);
    expect(intentChangesAgentLocation(null)).toBe(false);
    expect(effectiveAgentDeviceId(remoteSession, null)).toBe('device-office-pc');
    expect(effectiveAgentDeviceId(localSession, null)).toBeNull();
    expect(effectiveAgentDeviceId(remoteSession, intentTo(null))).toBeNull();
    expect(effectiveAgentDeviceId(localSession, intentTo('device-studio-mac'))).toBe('device-studio-mac');
    expect(effectiveAgentDeviceId(remoteSession, {
      targetAgentKind: 'codex', model: 'm', providerId: null,
    })).toBe('device-office-pc');
  });

  it.each([
    { session: localSession, catalogDeviceId: null },
    { session: remoteSession, catalogDeviceId: 'device-office-pc' },
  ])('omits the position when selecting from the task’s current computer', (input) => {
    expect(resolveAgentLocationPick({ ...input, movable: false })).toEqual({});
  });

  it.each([
    { session: localSession, catalogDeviceId: 'device-studio-mac' },
    { session: remoteSession, catalogDeviceId: null },
    { session: remoteSession, catalogDeviceId: 'device-studio-mac' },
  ])('only emits a move when the task can change computers', (input) => {
    expect(resolveAgentLocationPick({ ...input, movable: true })).toEqual({ agentDeviceId: input.catalogDeviceId });
    expect(resolveAgentLocationPick({ ...input, movable: false })).toBeNull();
  });

  it('reads the boundary location only when the Agent changed computers', () => {
    expect(readAgentSwitchLocationTarget(undefined)).toBeNull();
    expect(readAgentSwitchLocationTarget({ fromAgentKind: 'cc', toAgentKind: 'codex' })).toBeNull();
    expect(readAgentSwitchLocationTarget({ toAgentDeviceId: null, toAgentDeviceName: 'Studio Mac' }))
      .toEqual({ kind: 'named', name: 'Studio Mac' });
    expect(readAgentSwitchLocationTarget({ toAgentDeviceId: null, toAgentDeviceName: null }))
      .toEqual({ kind: 'thisComputer' });
    expect(readAgentSwitchLocationTarget({ toAgentDeviceId: 'device-office-pc', toAgentDeviceName: ' ' }))
      .toEqual({ kind: 'otherComputer' });
  });
});

describe('composer model pill copy (aligned with desktop §1.1)', () => {
  const labels = {
    preparation: (state: 'preparing' | 'failed') => (state === 'preparing' ? '准备中…' : '切换失败'),
    nextAgentSwitch: (agent: string, model: string) => `下条切到 ${agent} · ${model}`,
    nextModelSelection: (model: string) => `下条 · ${model}`,
  };

  it.each([
    {
      name: 'pending built-in cross-engine switch omits pending and engine prefixes on the pill',
      input: {
        builtinModelSummary: 'GPT-6 Astra · 高',
        builtinSwitch: { targetAgentKind: 'codex' as const, switchesAgent: true },
        nextAgentDeviceName: 'Mac Studio',
      },
      expected: {
        label: 'GPT-6 Astra · 高',
        accessibilityDetails: '下条切到 Codex · GPT-6 Astra · 高, Mac Studio',
      },
    },
    {
      name: 'pending built-in same-engine switch keeps next-message context only in accessibility',
      input: {
        builtinModelSummary: 'Opus 4.8 · 中',
        builtinSwitch: { targetAgentKind: 'claude-code' as const, switchesAgent: false },
      },
      expected: {
        label: 'Opus 4.8 · 中',
        accessibilityDetails: '下条 · Opus 4.8 · 中',
      },
    },
    {
      name: 'pending plugin engine with concrete model omits both pending and engine/device prefixes',
      input: {
        pluginEngine: {
          engineName: 'Antigravity',
          sourceName: 'Antigravity · Mac Studio',
          modelSummary: 'Gemini 4 Neon · 超高',
          isDefaultModel: false,
          pending: true,
        },
        builtinModelSummary: 'Opus 4.8',
      },
      expected: {
        label: 'Gemini 4 Neon · 超高',
        accessibilityDetails: '下条切到 Antigravity · Mac Studio · Gemini 4 Neon · 超高',
      },
    },
    {
      name: 'plugin engine with default model keeps engine name prefix in pending and steady states',
      input: {
        pluginEngine: {
          engineName: 'Antigravity',
          sourceName: 'Antigravity',
          modelSummary: '默认模型',
          isDefaultModel: true,
          pending: true,
        },
        builtinModelSummary: 'Opus 4.8',
      },
      expected: {
        label: 'Antigravity · 默认模型',
        accessibilityDetails: '下条切到 Antigravity · 默认模型',
      },
    },
    {
      name: 'steady-state plugin engine with default model keeps engine name without next-switch wording',
      input: {
        pluginEngine: {
          engineName: 'Antigravity',
          sourceName: 'Antigravity',
          modelSummary: '默认模型 · 高',
          isDefaultModel: true,
          pending: false,
        },
        builtinModelSummary: 'Opus 4.8',
        nextAgentDeviceName: 'Mac Studio',
      },
      expected: {
        label: 'Antigravity · 默认模型 · 高',
        accessibilityDetails: 'Antigravity · 默认模型 · 高, Mac Studio',
      },
    },
    {
      name: 'preparing state still surfaces on both pill and accessibility',
      input: {
        preparation: 'preparing' as const,
        pluginEngine: {
          engineName: 'Antigravity',
          sourceName: 'Antigravity',
          modelSummary: 'Gemini 4 Neon',
          isDefaultModel: false,
          pending: true,
        },
        builtinModelSummary: 'Opus 4.8',
      },
      expected: {
        label: '准备中… · Gemini 4 Neon',
        accessibilityDetails: '准备中… · 下条切到 Antigravity · Gemini 4 Neon',
      },
    },
    {
      name: 'failed state still surfaces on both pill and accessibility',
      input: {
        preparation: 'failed' as const,
        builtinModelSummary: 'GPT-6 Astra · 高',
        builtinSwitch: { targetAgentKind: 'codex' as const, switchesAgent: true },
      },
      expected: {
        label: '切换失败 · GPT-6 Astra · 高',
        accessibilityDetails: '切换失败 · 下条切到 Codex · GPT-6 Astra · 高',
      },
    },
    {
      name: 'steady-state built-in task renders plain model summary',
      input: {
        builtinModelSummary: 'Opus 4.8 · 高',
        builtinSwitch: null,
      },
      expected: {
        label: 'Opus 4.8 · 高',
        accessibilityDetails: 'Opus 4.8 · 高',
      },
    },
  ])('$name', ({ input, expected }) => {
    expect(resolveComposerModelPillCopy({ ...input, labels })).toEqual(expected);
  });
});

describe('session model switch reconciliation and superseded guards', () => {
  const baseSession = (patch: Partial<RemoteSession> = {}): RemoteSession => ({
    id: 's1',
    userId: 'u1',
    title: 'Task',
    workingDir: '/repo',
    workspaceKind: 'project',
    model: 'claude-sonnet-4-6',
    providerId: 'anthropic',
    effort: 'medium',
    permissionMode: 'auto',
    fastMode: false,
    status: 'active',
    agentKind: 'cc',
    userSendAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  });

  it('detects superseded responses from setModel and switchSessionAgent', () => {
    expect(isModelSetSuperseded({ deferred: false, superseded: true })).toBe(true);
    expect(isModelSetSuperseded({ deferred: false, superseded: false })).toBe(false);
    expect(isModelSetSuperseded(undefined)).toBe(false);
    expect(isAgentSwitchSuperseded({ switched: false, sameEngineSuperseded: true })).toBe(true);
    expect(isAgentSwitchSuperseded({ switched: false, superseded: true })).toBe(true);
    expect(isAgentSwitchSuperseded({ switched: true, deferred: false })).toBe(false);
  });

  it('commits authoritative new model fields when immediate switch settles without reverting to the old model', async () => {
    const applied: Array<Partial<RemoteSession>> = [];
    const requestReseed = vi.fn();
    await reconcileImmediateAgentSwitch({
      deviceId: 'dev-1',
      sessionId: 's1',
      target: {
        targetAgentKind: 'codex',
        model: 'gpt-5.4',
        providerId: 'openai',
        effort: 'high',
        fastMode: true,
        agentDeviceId: 'studio-mac',
      },
      maker: {
        getSession: async () => baseSession({
          agentKind: 'codex',
          model: 'gpt-5.4',
          providerId: 'openai',
          effort: 'high',
          fastMode: true,
          agentDeviceId: 'studio-mac',
          modelGroupBinding: null,
        }),
        getSessionAgentSwitchIntent: async () => null,
      },
      store: {
        applySessionPatch: (_deviceId, _sessionId, patch) => { applied.push(patch); },
        requestReseed,
      },
      isCurrent: () => true,
    });

    expect(requestReseed).not.toHaveBeenCalled();
    expect(applied).toEqual([
      expect.objectContaining({
        agentKind: 'codex',
        model: 'gpt-5.4',
        providerId: 'openai',
        effort: 'high',
        fastMode: true,
        agentDeviceId: 'studio-mac',
        modelGroupBinding: null,
        agentSwitchIntent: null,
        pluginEngineSwitchIntent: null,
      }),
    ]);
  });

  it('falls back to target model fields and requests reseed when immediate switch getSession fails', async () => {
    const applied: Array<Partial<RemoteSession>> = [];
    const requestReseed = vi.fn();
    await reconcileImmediateAgentSwitch({
      deviceId: 'dev-1',
      sessionId: 's1',
      target: {
        targetAgentKind: 'claude-code',
        model: 'claude-opus-4-6',
        providerId: 'anthropic',
        effort: 'max',
        fastMode: false,
      },
      maker: {
        getSession: async () => { throw new Error('timeout'); },
        getSessionAgentSwitchIntent: async () => null,
      },
      store: {
        applySessionPatch: (_deviceId, _sessionId, patch) => { applied.push(patch); },
        requestReseed,
      },
      isCurrent: () => true,
    });

    expect(requestReseed).toHaveBeenCalledWith('dev-1');
    expect(applied).toEqual([
      {
        agentKind: 'cc',
        model: 'claude-opus-4-6',
        providerId: 'anthropic',
        effort: 'max',
        fastMode: false,
        modelGroupBinding: null,
        agentSwitchIntent: null,
        pluginEngineSwitchIntent: null,
      },
    ]);
  });

  it('drops immediate switch reconciliation when superseded by a newer local write', async () => {
    const applySessionPatch = vi.fn();
    const requestReseed = vi.fn();
    await reconcileImmediateAgentSwitch({
      deviceId: 'dev-1',
      sessionId: 's1',
      target: { targetAgentKind: 'codex', model: 'gpt-5.4', providerId: 'openai' },
      maker: {
        getSession: async () => baseSession({ agentKind: 'codex', model: 'gpt-5.4' }),
        getSessionAgentSwitchIntent: async () => null,
      },
      store: { applySessionPatch, requestReseed },
      isCurrent: () => false,
    });

    expect(applySessionPatch).not.toHaveBeenCalled();
    expect(requestReseed).not.toHaveBeenCalled();
  });

  it('refetches authoritative session model and modelGroupBinding when setModel is superseded', async () => {
    const applied: Array<Partial<RemoteSession>> = [];
    const hostBinding: NonNullable<RemoteSession['modelGroupBinding']> = {
      selection: { type: 'route', id: 'grp-1' },
      routeName: 'Smart Route',
      autoSwitch: true,
    };
    await recoverOptimisticControlPatch({
      deviceId: 'dev-1',
      sessionId: 's1',
      optimisticPatch: {
        model: 'gpt-5.4',
        providerId: 'openai',
        effort: 'high',
        fastMode: true,
        modelGroupBinding: null,
      },
      rollbackPatch: {
        model: 'old-model',
        providerId: 'old-provider',
        effort: 'low',
        fastMode: false,
        modelGroupBinding: hostBinding,
      },
      recover: 'refetch',
      maker: {
        getSession: async () => baseSession({
          model: 'authoritative-host-model',
          providerId: 'anthropic',
          effort: 'medium',
          fastMode: false,
          modelGroupBinding: hostBinding,
        }),
        getSessionAgentSwitchIntent: async () => null,
      },
      store: {
        applySessionPatch: (_deviceId, _sessionId, patch) => { applied.push(patch); },
      },
    });

    expect(applied).toEqual([
      {
        model: 'authoritative-host-model',
        providerId: 'anthropic',
        effort: 'medium',
        fastMode: false,
        modelGroupBinding: hostBinding,
      },
    ]);
  });

  it('clears omitted modelGroupBinding when recovery getSession returns an unbound host session', async () => {
    const hostBinding: NonNullable<RemoteSession['modelGroupBinding']> = {
      selection: { type: 'route', id: 'grp-1' },
      routeName: 'Smart Route',
      autoSwitch: true,
    };
    const unboundSession = baseSession({ model: 'gpt-5.4', providerId: 'openai' });
    delete (unboundSession as Partial<RemoteSession>).modelGroupBinding;
    expect(Object.prototype.hasOwnProperty.call(unboundSession, 'modelGroupBinding')).toBe(false);

    const failedSwitchApplied: Array<Partial<RemoteSession>> = [];
    await reconcileFailedAgentSwitch({
      deviceId: 'dev-1',
      sessionId: 's1',
      fallbackPatch: {
        agentSwitchIntent: null,
        pluginEngineSwitchIntent: null,
        modelGroupBinding: hostBinding,
      },
      maker: {
        getSession: async () => unboundSession,
        getSessionAgentSwitchIntent: async () => null,
      },
      store: {
        applySessionPatch: (_deviceId, _sessionId, patch) => { failedSwitchApplied.push(patch); },
      },
      isCurrent: () => true,
    });
    expect(failedSwitchApplied).toEqual([
      expect.objectContaining({
        model: 'gpt-5.4',
        providerId: 'openai',
        modelGroupBinding: null,
        agentSwitchIntent: null,
        pluginEngineSwitchIntent: null,
      }),
    ]);

    const refetchApplied: Array<Partial<RemoteSession>> = [];
    await recoverOptimisticControlPatch({
      deviceId: 'dev-1',
      sessionId: 's1',
      optimisticPatch: { model: 'claude-opus-4-6', modelGroupBinding: null },
      rollbackPatch: { model: 'old-model', modelGroupBinding: hostBinding },
      recover: 'refetch',
      maker: {
        getSession: async () => unboundSession,
        getSessionAgentSwitchIntent: async () => null,
      },
      store: {
        applySessionPatch: (_deviceId, _sessionId, patch) => { refetchApplied.push(patch); },
      },
    });
    expect(refetchApplied).toEqual([{ model: 'gpt-5.4', modelGroupBinding: null }]);

    const partialIntentFailureApplied: Array<Partial<RemoteSession>> = [];
    const previousIntent: NonNullable<RemoteSession['agentSwitchIntent']> = {
      targetAgentKind: 'codex',
      model: 'gpt-5.3',
      providerId: 'openai',
    };
    const previousPluginIntent: NonNullable<RemoteSession['pluginEngineSwitchIntent']> = {
      providerId: 'acp-plugin:demo',
      model: 'acp-old',
      agentDeviceId: null,
    };
    await recoverOptimisticControlPatch({
      deviceId: 'dev-1',
      sessionId: 's1',
      optimisticPatch: {
        model: 'acp-new',
        agentSwitchIntent: null,
        pluginEngineSwitchIntent: null,
        modelGroupBinding: null,
      },
      rollbackPatch: {
        model: 'old-model',
        agentSwitchIntent: previousIntent,
        pluginEngineSwitchIntent: previousPluginIntent,
        modelGroupBinding: hostBinding,
      },
      recover: 'refetch',
      maker: {
        getSession: async () => unboundSession,
        getSessionAgentSwitchIntent: async () => { throw new Error('intent timeout'); },
      },
      store: {
        applySessionPatch: (_deviceId, _sessionId, patch) => { partialIntentFailureApplied.push(patch); },
      },
    });
    expect(partialIntentFailureApplied).toEqual([{
      model: 'gpt-5.4',
      agentSwitchIntent: previousIntent,
      pluginEngineSwitchIntent: previousPluginIntent,
      modelGroupBinding: null,
    }]);

    const supersededApplied: Array<Partial<RemoteSession>> = [];
    await recoverOptimisticControlPatch({
      deviceId: 'dev-1',
      sessionId: 's1',
      optimisticPatch: { model: 'acp-new', modelGroupBinding: null },
      rollbackPatch: { model: 'old-model', modelGroupBinding: hostBinding },
      recover: 'refetch',
      maker: {
        getSession: async () => unboundSession,
        getSessionAgentSwitchIntent: async () => null,
      },
      store: {
        applySessionPatch: (_deviceId, _sessionId, patch) => { supersededApplied.push(patch); },
      },
      isCurrent: () => false,
    });
    expect(supersededApplied).toEqual([]);
  });

  it('reconciles failed switch with authoritative session fields and falls back when RPC fails', async () => {
    const hostBinding: NonNullable<RemoteSession['modelGroupBinding']> = {
      selection: { type: 'route', id: 'grp-1' },
      routeName: 'Smart Route',
      autoSwitch: true,
    };
    const applied: Array<Partial<RemoteSession>> = [];
    await reconcileFailedAgentSwitch({
      deviceId: 'dev-1',
      sessionId: 's1',
      fallbackPatch: {
        agentSwitchIntent: null,
        pluginEngineSwitchIntent: null,
        modelGroupBinding: hostBinding,
      },
      maker: {
        getSession: async () => { throw new Error('offline'); },
        getSessionAgentSwitchIntent: async () => { throw new Error('offline'); },
      },
      store: {
        applySessionPatch: (_deviceId, _sessionId, patch) => { applied.push(patch); },
      },
      isCurrent: () => true,
    });
    expect(applied).toEqual([{
      agentSwitchIntent: null,
      pluginEngineSwitchIntent: null,
      modelGroupBinding: hostBinding,
    }]);
  });

  it('refreshes authoritative model state without clobbering newer writes or stale auth owners', async () => {
    const guard = createLatestWriteGuard();
    const pendingWrites = createPendingWriteTracker();

    const partialApplied: Array<Partial<RemoteSession>> = [];
    const unbound = baseSession({
      model: 'gpt-5.4',
      providerId: 'openai',
      effort: 'max',
      fastMode: true,
    });
    delete (unbound as Partial<RemoteSession>).modelGroupBinding;
    await refreshAuthoritativeSessionModelState({
      deviceId: 'dev-1',
      sessionId: 's1',
      maker: {
        getSession: async () => unbound,
        getSessionAgentSwitchIntent: async () => { throw new Error('timeout'); },
      },
      store: {
        applySessionPatch: (_deviceId, _sessionId, patch) => { partialApplied.push(patch); },
      },
      guard,
      pendingWrites,
      isCurrent: () => true,
    });
    expect(partialApplied).toEqual([
      expect.objectContaining({
        model: 'gpt-5.4',
        effort: 'max',
        fastMode: true,
        modelGroupBinding: null,
      }),
    ]);
    expect(partialApplied[0]).not.toHaveProperty('agentSwitchIntent');

    let resolveGetSession!: (value: RemoteSession) => void;
    const inflightSession = new Promise<RemoteSession>((resolve) => { resolveGetSession = resolve; });
    const concurrentApplied: Array<Partial<RemoteSession>> = [];
    const inflight = refreshAuthoritativeSessionModelState({
      deviceId: 'dev-1',
      sessionId: 's1',
      maker: {
        getSession: () => inflightSession,
        getSessionAgentSwitchIntent: async () => null,
      },
      store: {
        applySessionPatch: (_deviceId, _sessionId, patch) => { concurrentApplied.push(patch); },
      },
      guard,
      pendingWrites,
      isCurrent: () => true,
    });
    const newerWrite = guard.begin('s1', ['effort']);
    newerWrite.markSettled();
    resolveGetSession(baseSession({
      model: 'gpt-5.4',
      effort: 'low',
      fastMode: true,
      runtimeGeneration: 9,
      modelGroupBinding: null,
    }));
    await inflight;
    expect(concurrentApplied).toHaveLength(1);
    expect(concurrentApplied[0]).toMatchObject({ model: 'gpt-5.4', fastMode: true, modelGroupBinding: null });
    expect(concurrentApplied[0]).not.toHaveProperty('effort');
    expect(concurrentApplied[0]).not.toHaveProperty('runtimeGeneration');

    const staleOwnerApplied: Array<Partial<RemoteSession>> = [];
    await refreshAuthoritativeSessionModelState({
      deviceId: 'dev-1',
      sessionId: 's1',
      maker: {
        getSession: async () => unbound,
        getSessionAgentSwitchIntent: async () => null,
      },
      store: {
        applySessionPatch: (_deviceId, _sessionId, patch) => { staleOwnerApplied.push(patch); },
      },
      guard,
      pendingWrites,
      isCurrent: () => false,
    });
    expect(staleOwnerApplied).toEqual([]);

    const extraApplied: Array<Partial<RemoteSession>> = [];
    const extraInflightSession = new Promise<RemoteSession>((resolve) => { resolveGetSession = resolve; });
    const extraRun = refreshAuthoritativeSessionModelState({
      deviceId: 'dev-1',
      sessionId: 's1',
      maker: {
        getSession: () => extraInflightSession,
        getSessionAgentSwitchIntent: async () => null,
      },
      store: {
        applySessionPatch: (_deviceId, _sessionId, patch) => { extraApplied.push(patch); },
      },
      guard,
      pendingWrites,
      extraFields: ['permissionMode', 'planModeEnabled'],
      isCurrent: () => true,
    });
    const newerPerm = guard.begin('s1', ['permissionMode']);
    newerPerm.markSettled();
    resolveGetSession(baseSession({
      model: 'gpt-5.4',
      effort: 'high',
      fastMode: false,
      runtimeGeneration: 10,
      modelGroupBinding: null,
      permissionMode: 'bypassPermissions',
      planModeEnabled: true,
    }));
    await extraRun;
    expect(extraApplied).toHaveLength(1);
    expect(extraApplied[0]).toMatchObject({
      model: 'gpt-5.4',
      runtimeGeneration: 10,
      planModeEnabled: true,
    });
    expect(extraApplied[0]).not.toHaveProperty('permissionMode');
  });
});
