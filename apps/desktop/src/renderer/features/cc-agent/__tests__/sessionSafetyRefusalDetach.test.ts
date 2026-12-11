import { describe, expect, it, vi } from 'vitest';
import { callbacksFromSessionModule } from './loadSidebarCallback';

const sessionCallback = callbacksFromSessionModule('CCAgentSessionView.tsx');

type SafetySwitchState = {
  sessionId: string;
  errorKey: string;
  model: string;
  source?: 'staged-model-group';
} | null;

describe('CCAgentSessionView staged model-group safety refusal detach', () => {
  it('clears staged safety-refusal model state when detaching a deferred Smart Routing route, without clearing manual switches', async () => {
    let safetyState: SafetySwitchState = null;
    const setSafetyRefusalSwitchedModel = (
      next: SafetySwitchState | ((prev: SafetySwitchState) => SafetySwitchState),
    ) => {
      safetyState = typeof next === 'function' ? next(safetyState) : next;
    };
    const activeSafetyRefusalKeyRef = { current: 'live:err-1' };
    const noteSafetyRefusalModelSwitched = sessionCallback('noteSafetyRefusalModelSwitched', {
      sessionId: 's1',
      activeSafetyRefusalKeyRef,
      setSafetyRefusalSwitchedModel,
    });
    const clearStagedSafetyRefusalModelSwitch = sessionCallback('clearStagedSafetyRefusalModelSwitch', {
      sessionId: 's1',
      setSafetyRefusalSwitchedModel,
    });

    const setDetachedBindingKey = vi.fn();
    const finishSwitch = vi.fn();
    const toast = { success: vi.fn(), warning: vi.fn() };
    const switchTaskByModelGroup = sessionCallback('switchTaskByModelGroup', {
      sessionId: 's1',
      hasPendingAgentSendDispatch: () => false,
      hasPendingAgentSwitchOperation: () => false,
      beginAgentSwitchOperation: () => finishSwitch,
      sessionNavigationVersionRef: { current: 1 },
      session: { agentKind: 'codex', providerId: 'openai', agentDeviceId: null, remoteHostId: null },
      modelGroupsConfig: null,
      findModelGroupRoute: () => null,
      modelGroupsTaskDeviceId: null,
      resolveDeviceModelGroup: vi.fn(),
      resolveModelGroup: vi.fn(async () => ({
        outcome: 'routed',
        supportsDeferredSessionSelection: true,
        groupName: 'Expert',
        modelName: 'Claude Opus 4.6',
        sourceName: 'Anthropic',
        route: { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-4-6' },
      })),
      isSameAcpModelRoute: () => false,
      stageDeviceSessionModelGroup: vi.fn(),
      stageSessionModelGroup: vi.fn(async () => ({ staged: true })),
      setDetachedBindingKey,
      noteSafetyRefusalModelSwitched,
      toast,
      t: (key: string) => key,
      uiLocale: 'zh-CN',
      modelGroupSwitchLocationName: () => null,
      modelGroupSwitchFailedText: () => 'failed',
      modelGroupSwitchUnavailableText: () => 'unavailable',
      pluginEngineSwitchSelectRef: { current: null },
      sessionModelPickRef: { current: null },
      isPluginEngineEffort: () => false,
      dbToMakerAgentKind: (kind: string) => kind,
      bindDeviceModelGroupSession: vi.fn(),
      bindModelGroupSession: vi.fn(),
    });

    expect(await switchTaskByModelGroup({ type: 'route', id: 'expert' })).toBe(true);
    expect(safetyState).toEqual({
      sessionId: 's1',
      errorKey: 'live:err-1',
      model: 'claude-opus-4-6',
      source: 'staged-model-group',
    });

    const unbindModelGroupSession = vi.fn(async () => true);
    const detachTaskModelGroup = sessionCallback('detachTaskModelGroup', {
      sessionId: 's1',
      hasPendingAgentSwitchOperation: () => false,
      beginAgentSwitchOperation: () => finishSwitch,
      sessionManagedKey: 's1\u0000route:expert',
      setDetachedBindingKey,
      clearStagedSafetyRefusalModelSwitch,
      modelGroupsTaskDeviceId: null,
      unbindDeviceModelGroupSession: vi.fn(),
      unbindModelGroupSession,
      toast,
      t: (key: string) => key,
    });

    expect(detachTaskModelGroup()).toBe(true);
    expect(safetyState).toBeNull();
    expect(setDetachedBindingKey).toHaveBeenCalledWith('s1\u0000route:expert');
    await Promise.resolve();
    expect(unbindModelGroupSession).toHaveBeenCalledWith('s1');

    noteSafetyRefusalModelSwitched('claude-sonnet-4-6');
    expect(safetyState).toEqual({
      sessionId: 's1',
      errorKey: 'live:err-1',
      model: 'claude-sonnet-4-6',
    });
    expect(detachTaskModelGroup()).toBe(true);
    expect(safetyState).toEqual({
      sessionId: 's1',
      errorKey: 'live:err-1',
      model: 'claude-sonnet-4-6',
    });
  });
});
