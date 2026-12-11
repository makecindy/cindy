import { describe, expect, it, vi } from 'vitest';
import {
  armSafetyRefusalAutoRetry,
  clearStagedSafetyRefusalInEpisode,
  disarmSafetyRefusalAutoRetry,
  effectiveSafetyRefusalModelId,
  hasSwitchedSafetyRefusalModel,
  noteSafetyRefusalModelSwitchedInEpisode,
  syncSafetyRefusalEpisode,
  type SafetyRefusalEpisodeState,
} from '@cindy/maker-shared/safety-refusal-ui-state';
import { callbacksFromSessionModule } from './loadSidebarCallback';

const sessionCallback = callbacksFromSessionModule('CCAgentSessionView.tsx');

describe('CCAgentSessionView safety refusal episode callbacks', () => {
  it('clears staged safety-refusal model state when detaching a deferred Smart Routing route, without clearing manual switches', async () => {
    const safetyRefusalEpisodeRef: { current: SafetyRefusalEpisodeState | null } = {
      current: {
        sessionId: 's1',
        persistedMessageId: null,
        refusedCanonicalModel: 'gpt-5.4',
        switchedModel: null,
        pendingAutoRetry: null,
      },
    };
    const updateSafetyRefusalEpisode = (
      updater: (prev: SafetyRefusalEpisodeState | null) => SafetyRefusalEpisodeState | null,
    ) => {
      const next = updater(safetyRefusalEpisodeRef.current);
      safetyRefusalEpisodeRef.current = next;
      return next;
    };
    const noteSafetyRefusalModelSwitched = sessionCallback('noteSafetyRefusalModelSwitched', {
      sessionId: 's1',
      updateSafetyRefusalEpisode,
      noteSafetyRefusalModelSwitchedInEpisode,
      isSafetyRefusalOfferRef: { current: true },
      safetyRefusalPersistedMessageIdRef: { current: null },
      sessionPersistedSafetyCanonicalModelRef: { current: 'gpt-5.4' },
    });
    const clearStagedSafetyRefusalModelSwitch = sessionCallback('clearStagedSafetyRefusalModelSwitch', {
      sessionId: 's1',
      updateSafetyRefusalEpisode,
      clearStagedSafetyRefusalInEpisode,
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
    expect(safetyRefusalEpisodeRef.current?.switchedModel).toEqual({
      model: 'claude-opus-4-6',
      source: 'staged-model-group',
      selectionKey: 'route:expert',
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
    expect(safetyRefusalEpisodeRef.current?.switchedModel).toBeNull();
    expect(setDetachedBindingKey).toHaveBeenCalledWith('s1\u0000route:expert');
    await Promise.resolve();
    expect(unbindModelGroupSession).toHaveBeenCalledWith('s1');

    noteSafetyRefusalModelSwitched('claude-sonnet-4-6');
    expect(safetyRefusalEpisodeRef.current?.switchedModel).toEqual({
      model: 'claude-sonnet-4-6',
    });
    expect(detachTaskModelGroup()).toBe(true);
    expect(safetyRefusalEpisodeRef.current?.switchedModel).toEqual({
      model: 'claude-sonnet-4-6',
    });
  });

  it('auto-retries on tail card when a live safety refusal settles to tail after model switch', () => {
    const safetyRefusalEpisodeRef: { current: SafetyRefusalEpisodeState | null } = {
      current: syncSafetyRefusalEpisode(null, {
        sessionId: 's1',
        isActive: true,
        persistedMessageId: null,
        persistedCanonicalModel: 'gpt-5.4',
        stagedSelectionKey: null,
        isBusyOrRunning: false,
      }),
    };
    const updateSafetyRefusalEpisode = (
      updater: (prev: SafetyRefusalEpisodeState | null) => SafetyRefusalEpisodeState | null,
    ) => {
      const next = updater(safetyRefusalEpisodeRef.current);
      safetyRefusalEpisodeRef.current = next;
      return next;
    };
    const isSafetyRefusalOfferRef = { current: true };
    const isLiveSafetyRefusalErrorRef = { current: true };
    const isTailSafetyRefusalActiveRef = { current: false };
    const safetyRefusalPersistedMessageIdRef: { current: string | null } = { current: null };
    const sessionPersistedSafetyCanonicalModelRef: { current: string | null } = { current: 'gpt-5.4' };
    const fallbackEffectiveSafetyModelIdRef: { current: string | null } = { current: 'gpt-5.4' };

    const openModelPicker = vi.fn();
    const handleLiveSwitchModelAndRetry = sessionCallback('handleLiveSwitchModelAndRetry', {
      sessionId: 's1',
      isSafetyRefusalOffer: true,
      canSwitchModelForSafetyRefusal: true,
      updateSafetyRefusalEpisode,
      armSafetyRefusalAutoRetry,
      safetyRefusalPersistedMessageIdRef,
      sessionPersistedSafetyCanonicalModelRef,
      getCurrentRecoveryClientId: () => 'user-1',
      sharedTaskRecovery: { openModelPicker },
    });
    const noteSafetyRefusalModelSwitched = sessionCallback('noteSafetyRefusalModelSwitched', {
      sessionId: 's1',
      updateSafetyRefusalEpisode,
      noteSafetyRefusalModelSwitchedInEpisode,
      isSafetyRefusalOfferRef,
      safetyRefusalPersistedMessageIdRef,
      sessionPersistedSafetyCanonicalModelRef,
    });
    const handleRetry = vi.fn();
    const handleContinueAfterError = vi.fn();
    const handleErrorTailContinue = vi.fn();
    const triggerPendingSafetySwitchRetry = sessionCallback('triggerPendingSafetySwitchRetry', {
      sessionId: 's1',
      safetyRefusalEpisodeRef,
      isSafetyRefusalOfferRef,
      updateSafetyRefusalEpisode,
      hasPendingAgentSwitchOperation: () => false,
      safetyRefusalPersistedMessageIdRef,
      effectiveSafetyRefusalModelId,
      fallbackEffectiveSafetyModelIdRef,
      usageModelSelection: (model: string) => ({ servingUsageId: model.toLowerCase() }),
      hasSwitchedSafetyRefusalModel,
      disarmSafetyRefusalAutoRetry,
      isLiveSafetyRefusalErrorRef,
      errorRetryText: null,
      handleRetry,
      getCurrentRecoveryClientId: () => null,
      canContinueError: false,
      handleContinueAfterError,
      isTailSafetyRefusalActiveRef,
      handleErrorTailContinue,
    });

    handleLiveSwitchModelAndRetry();
    expect(openModelPicker).toHaveBeenCalledTimes(1);

    noteSafetyRefusalModelSwitched('claude-sonnet-4-6');
    sessionPersistedSafetyCanonicalModelRef.current = 'claude-sonnet-4-6';
    fallbackEffectiveSafetyModelIdRef.current = 'claude-sonnet-4-6';
    safetyRefusalPersistedMessageIdRef.current = 'err-42';
    isLiveSafetyRefusalErrorRef.current = false;
    isTailSafetyRefusalActiveRef.current = true;
    updateSafetyRefusalEpisode((prev) =>
      syncSafetyRefusalEpisode(prev, {
        sessionId: 's1',
        isActive: true,
        persistedMessageId: 'err-42',
        persistedCanonicalModel: 'claude-sonnet-4-6',
        stagedSelectionKey: null,
        isBusyOrRunning: false,
      }),
    );

    expect(triggerPendingSafetySwitchRetry()).toBe(true);
    expect(handleRetry).not.toHaveBeenCalled();
    expect(handleContinueAfterError).not.toHaveBeenCalled();
    expect(handleErrorTailContinue).toHaveBeenCalledTimes(1);
    expect(safetyRefusalEpisodeRef.current?.pendingAutoRetry).toBeNull();
    expect(safetyRefusalEpisodeRef.current?.refusedCanonicalModel).toBe('gpt-5.4');
  });
});
