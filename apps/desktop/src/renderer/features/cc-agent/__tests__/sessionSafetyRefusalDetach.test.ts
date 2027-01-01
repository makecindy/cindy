import { describe, expect, it, vi } from 'vitest';
import {
  armSafetyRefusalAutoRetry,
  clearStagedSafetyRefusalInEpisode,
  disarmSafetyRefusalAutoRetry,
  effectiveSafetyRefusalModelId,
  hasSwitchedSafetyRefusalModel,
  noteSafetyRefusalModelSwitchedInEpisode,
  syncSafetyRefusalEpisode,
  type SafetyRefusalActiveIdentity,
  type SafetyRefusalEpisodeState,
} from '@cindy/maker-shared/safety-refusal-ui-state';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { callbacksFromSessionModule } from './loadSidebarCallback';

const sessionCallback = callbacksFromSessionModule('CCAgentSessionView.tsx');

describe('CCAgentSessionView safety refusal episode callbacks', () => {
  it('clears staged safety-refusal model state when detaching a deferred Smart Routing route, without clearing manual switches', async () => {
    const activeSafetyRefusalRef: { current: SafetyRefusalActiveIdentity | null } = {
      current: { surface: 'live', liveInstanceId: 'inst-1', persistedMessageId: null },
    };
    const safetyRefusalEpisodeRef: { current: SafetyRefusalEpisodeState | null } = {
      current: {
        sessionId: 's1',
        surface: 'live',
        liveInstanceId: 'inst-1',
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
      activeSafetyRefusalRef,
      sessionPersistedSafetyCanonicalModelRef: { current: 'gpt-5.4' },
    });
    const clearStagedSafetyRefusalModelSwitch = sessionCallback('clearStagedSafetyRefusalModelSwitch', {
      sessionId: 's1',
      updateSafetyRefusalEpisode,
      clearStagedSafetyRefusalInEpisode,
    });

    const setDetachedBindingKey = vi.fn();
    const recordToolRoute = vi.fn();
    const finishSwitch = vi.fn();
    const toast = { success: vi.fn(), warning: vi.fn() };
    const switchTaskByModelGroup = sessionCallback('switchTaskByModelGroup', {
      getDataOwnerGeneration, isDataOwnerGenerationCurrent,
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
      recordToolRoute,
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
    expect(recordToolRoute).toHaveBeenCalledExactlyOnceWith({ type: 'route', id: 'expert' }, 'claude-opus-4-6');
    expect(safetyRefusalEpisodeRef.current?.switchedModel).toEqual({
      model: 'claude-opus-4-6',
      source: 'staged-model-group',
      selectionKey: 'route:expert',
    });

    const unbindModelGroupSession = vi.fn(async () => true);
    const detachTaskModelGroup = sessionCallback('detachTaskModelGroup', {
      getDataOwnerGeneration, isDataOwnerGenerationCurrent, sessionNavigationVersionRef: { current: 1 },
      hasPendingAgentSendDispatch: () => false,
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

    expect(await detachTaskModelGroup()).toBe(true);
    expect(safetyRefusalEpisodeRef.current?.switchedModel).toBeNull();
    expect(setDetachedBindingKey).toHaveBeenCalledWith('s1\u0000route:expert');
    await Promise.resolve();
    expect(unbindModelGroupSession).toHaveBeenCalledWith('s1');

    noteSafetyRefusalModelSwitched('claude-sonnet-4-6');
    expect(safetyRefusalEpisodeRef.current?.switchedModel).toEqual({
      model: 'claude-sonnet-4-6',
    });
    expect(await detachTaskModelGroup()).toBe(true);
    expect(safetyRefusalEpisodeRef.current?.switchedModel).toEqual({
      model: 'claude-sonnet-4-6',
    });
  });

  it('does not let the model picker bypass the safety refusal retry gate', async () => {
    const rebuildClaudeSubscriptionSessionBeforeRetry = vi.fn();
    const retryLastError = vi.fn();
    const handleModelPickerSelectionApplied = sessionCallback('handleModelPickerSelectionApplied', {
      failedModelPickerRecoveryClientIdRef: { current: 'user-1' },
      isSafetyRefusalOffer: true,
      isHistoryRecoveryPending: () => false,
      getCurrentRecoveryClientId: () => 'user-1',
      invalidateHistoryRecoveryNavigation: vi.fn(),
      rebuildClaudeSubscriptionSessionBeforeRetry,
      retryLastError,
      errorReason: 'provider-safety-refusal',
    });

    await handleModelPickerSelectionApplied();

    expect(rebuildClaudeSubscriptionSessionBeforeRetry).not.toHaveBeenCalled();
    expect(retryLastError).not.toHaveBeenCalled();
  });

  it('does not retry a newer recovery item after the model picker was opened', async () => {
    const failedModelPickerRecoveryClientIdRef: { current: string | null } = { current: null };
    let currentRecoveryClientId: string | null = 'user-1';
    const openModelPicker = vi.fn();
    const handleOpenFailedModelPicker = sessionCallback('handleOpenFailedModelPicker', {
      failedModelPickerRecoveryClientIdRef,
      getCurrentRecoveryClientId: () => currentRecoveryClientId,
      sharedTaskRecovery: { openModelPicker },
    });
    handleOpenFailedModelPicker();
    expect(failedModelPickerRecoveryClientIdRef.current).toBe('user-1');
    expect(openModelPicker).toHaveBeenCalledOnce();

    currentRecoveryClientId = 'user-2';
    const rebuildClaudeSubscriptionSessionBeforeRetry = vi.fn();
    const retryLastError = vi.fn();
    const handleModelPickerSelectionApplied = sessionCallback('handleModelPickerSelectionApplied', {
      failedModelPickerRecoveryClientIdRef,
      isSafetyRefusalOffer: false,
      isHistoryRecoveryPending: () => false,
      getCurrentRecoveryClientId: () => currentRecoveryClientId,
      invalidateHistoryRecoveryNavigation: vi.fn(),
      rebuildClaudeSubscriptionSessionBeforeRetry,
      retryLastError,
      errorReason: 'model-context-usage-unknown',
      sessionId: 's1',
      makerChatStore: { getSnapshot: () => ({ inputRecovery: { kind: 'queue-head', clientId: 'user-2' } }) },
    });

    await handleModelPickerSelectionApplied({ expectedSwitchRevision: 3 });

    expect(rebuildClaudeSubscriptionSessionBeforeRetry).not.toHaveBeenCalled();
    expect(retryLastError).not.toHaveBeenCalled();
  });

  it('does not auto-retry a model picker recovery without a staged switch revision', async () => {
    const failedModelPickerRecoveryClientIdRef: { current: string | null } = { current: null };
    const currentRecoveryClientId = 'user-1';
    const handleOpenFailedModelPicker = sessionCallback('handleOpenFailedModelPicker', {
      failedModelPickerRecoveryClientIdRef,
      getCurrentRecoveryClientId: () => currentRecoveryClientId,
      sharedTaskRecovery: { openModelPicker: vi.fn() },
    });
    handleOpenFailedModelPicker();

    const rebuildClaudeSubscriptionSessionBeforeRetry = vi.fn();
    const retryLastError = vi.fn();
    const handleModelPickerSelectionApplied = sessionCallback('handleModelPickerSelectionApplied', {
      failedModelPickerRecoveryClientIdRef,
      isSafetyRefusalOffer: false,
      isHistoryRecoveryPending: () => false,
      getCurrentRecoveryClientId: () => currentRecoveryClientId,
      invalidateHistoryRecoveryNavigation: vi.fn(),
      rebuildClaudeSubscriptionSessionBeforeRetry,
      retryLastError,
      errorReason: 'model-context-usage-unknown',
    });

    await handleModelPickerSelectionApplied();

    expect(rebuildClaudeSubscriptionSessionBeforeRetry).not.toHaveBeenCalled();
    expect(retryLastError).not.toHaveBeenCalled();
  });

  it('retries the captured queue head with the staged switch revision', async () => {
    const failedModelPickerRecoveryClientIdRef: { current: string | null } = { current: null };
    let currentRecoveryClientId: string | null = 'user-1';
    const openModelPicker = vi.fn();
    const handleOpenFailedModelPicker = sessionCallback('handleOpenFailedModelPicker', {
      failedModelPickerRecoveryClientIdRef,
      getCurrentRecoveryClientId: () => currentRecoveryClientId,
      sharedTaskRecovery: { openModelPicker },
    });
    handleOpenFailedModelPicker();

    const rebuildClaudeSubscriptionSessionBeforeRetry = vi.fn(async () => {});
    const retryLastError = vi.fn(async () => {});
    const handleModelPickerSelectionApplied = sessionCallback('handleModelPickerSelectionApplied', {
      failedModelPickerRecoveryClientIdRef,
      isSafetyRefusalOffer: false,
      isHistoryRecoveryPending: () => false,
      getCurrentRecoveryClientId: () => currentRecoveryClientId,
      invalidateHistoryRecoveryNavigation: vi.fn(),
      rebuildClaudeSubscriptionSessionBeforeRetry,
      retryLastError,
      errorReason: 'model-context-usage-unknown',
      sessionId: 's1',
      makerChatStore: { getSnapshot: () => ({ inputRecovery: { kind: 'queue-head', clientId: 'user-1' } }) },
    });

    await handleModelPickerSelectionApplied({ expectedSwitchRevision: 3 });

    expect(retryLastError).toHaveBeenCalledWith('user-1', {
      expectedQueueHeadClientId: 'user-1',
      expectedSwitchRevision: 3,
    });
  });

  it('auto-retries on tail card when a live safety refusal settles to tail after model switch', () => {
    const activeSafetyRefusalRef: { current: SafetyRefusalActiveIdentity | null } = {
      current: { surface: 'live', liveInstanceId: 'inst-1', persistedMessageId: null },
    };
    const safetyRefusalEpisodeRef: { current: SafetyRefusalEpisodeState | null } = {
      current: syncSafetyRefusalEpisode(null, {
        sessionId: 's1',
        active: activeSafetyRefusalRef.current,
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
    const sessionPersistedSafetyCanonicalModelRef: { current: string | null } = { current: 'gpt-5.4' };
    const fallbackEffectiveSafetyModelIdRef: { current: string | null } = { current: 'gpt-5.4' };

    const openModelPicker = vi.fn();
    const handleLiveSwitchModelAndRetry = sessionCallback('handleLiveSwitchModelAndRetry', {
      sessionId: 's1',
      activeSafetyRefusalRef,
      canSwitchModelForSafetyRefusal: true,
      updateSafetyRefusalEpisode,
      armSafetyRefusalAutoRetry,
      sessionPersistedSafetyCanonicalModelRef,
      getCurrentRecoveryClientId: () => 'user-1',
      sharedTaskRecovery: { openModelPicker },
    });
    const noteSafetyRefusalModelSwitched = sessionCallback('noteSafetyRefusalModelSwitched', {
      sessionId: 's1',
      updateSafetyRefusalEpisode,
      noteSafetyRefusalModelSwitchedInEpisode,
      activeSafetyRefusalRef,
      sessionPersistedSafetyCanonicalModelRef,
    });
    const handleRetry = vi.fn();
    const handleContinueAfterError = vi.fn();
    const handleErrorTailContinue = vi.fn();
    const triggerPendingSafetySwitchRetry = sessionCallback('triggerPendingSafetySwitchRetry', {
      sessionId: 's1',
      safetyRefusalEpisodeRef,
      activeSafetyRefusalRef,
      updateSafetyRefusalEpisode,
      hasPendingAgentSwitchOperation: () => false,
      effectiveSafetyRefusalModelId,
      fallbackEffectiveSafetyModelIdRef,
      usageModelSelection: (model: string) => ({ servingUsageId: model.toLowerCase() }),
      hasSwitchedSafetyRefusalModel,
      disarmSafetyRefusalAutoRetry,
      errorRetryText: null,
      handleRetry,
      getCurrentRecoveryClientId: () => null,
      canContinueError: false,
      handleContinueAfterError,
      handleErrorTailContinue,
    });

    handleLiveSwitchModelAndRetry();
    expect(openModelPicker).toHaveBeenCalledTimes(1);

    noteSafetyRefusalModelSwitched('claude-sonnet-4-6');
    sessionPersistedSafetyCanonicalModelRef.current = 'claude-sonnet-4-6';
    fallbackEffectiveSafetyModelIdRef.current = 'claude-sonnet-4-6';
    activeSafetyRefusalRef.current = { surface: 'tail', liveInstanceId: null, persistedMessageId: 'err-42' };
    updateSafetyRefusalEpisode((prev) =>
      syncSafetyRefusalEpisode(prev, {
        sessionId: 's1',
        active: activeSafetyRefusalRef.current,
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
