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
      failedModelPickerRecoveryRef: { current: { nonce: 1, sessionId: 's1', recoveryClientId: 'user-1' } },
      sessionId: 's1',
      isSafetyRefusalOffer: true,
      isHistoryRecoveryPending: () => false,
      getCurrentRecoveryClientId: () => 'user-1',
      invalidateHistoryRecoveryNavigation: vi.fn(),
      rebuildClaudeSubscriptionSessionBeforeRetry,
      retryLastError,
      errorReason: 'provider-safety-refusal',
    });

    await handleModelPickerSelectionApplied({ requestNonce: 1, expectedSwitchRevision: 3 });

    expect(rebuildClaudeSubscriptionSessionBeforeRetry).not.toHaveBeenCalled();
    expect(retryLastError).not.toHaveBeenCalled();
  });

  it('does not retry a newer recovery item after the model picker was opened', async () => {
    const failedModelPickerRecoveryRef: { current: { nonce: number; sessionId: string; recoveryClientId: string } | null } = { current: null };
    let currentRecoveryClientId: string | null = 'user-1';
    const openModelPicker = vi.fn(() => 1);
    const handleOpenFailedModelPicker = sessionCallback('handleOpenFailedModelPicker', {
      failedModelPickerRecoveryRef,
      sessionId: 's1',
      getCurrentRecoveryClientId: () => currentRecoveryClientId,
      sharedTaskRecovery: { openModelPicker },
    });
    handleOpenFailedModelPicker();
    expect(failedModelPickerRecoveryRef.current).toEqual({
      nonce: 1,
      sessionId: 's1',
      recoveryClientId: 'user-1',
    });
    expect(openModelPicker).toHaveBeenCalledOnce();

    currentRecoveryClientId = 'user-2';
    const rebuildClaudeSubscriptionSessionBeforeRetry = vi.fn();
    const retryLastError = vi.fn();
    const handleModelPickerSelectionApplied = sessionCallback('handleModelPickerSelectionApplied', {
      failedModelPickerRecoveryRef,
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

    await handleModelPickerSelectionApplied({ requestNonce: 1, expectedSwitchRevision: 3 });

    expect(rebuildClaudeSubscriptionSessionBeforeRetry).not.toHaveBeenCalled();
    expect(retryLastError).not.toHaveBeenCalled();
  });

  it('does not auto-retry a model picker recovery without a staged switch revision', async () => {
    const failedModelPickerRecoveryRef: { current: { nonce: number; sessionId: string; recoveryClientId: string } | null } = { current: null };
    const currentRecoveryClientId = 'user-1';
    const handleOpenFailedModelPicker = sessionCallback('handleOpenFailedModelPicker', {
      failedModelPickerRecoveryRef,
      sessionId: 's1',
      getCurrentRecoveryClientId: () => currentRecoveryClientId,
      sharedTaskRecovery: { openModelPicker: vi.fn(() => 1) },
    });
    handleOpenFailedModelPicker();

    const rebuildClaudeSubscriptionSessionBeforeRetry = vi.fn();
    const retryLastError = vi.fn();
    const handleModelPickerSelectionApplied = sessionCallback('handleModelPickerSelectionApplied', {
      failedModelPickerRecoveryRef,
      sessionId: 's1',
      isSafetyRefusalOffer: false,
      isHistoryRecoveryPending: () => false,
      getCurrentRecoveryClientId: () => currentRecoveryClientId,
      invalidateHistoryRecoveryNavigation: vi.fn(),
      rebuildClaudeSubscriptionSessionBeforeRetry,
      retryLastError,
      errorReason: 'model-context-usage-unknown',
    });

    await handleModelPickerSelectionApplied({ requestNonce: 1 });

    expect(rebuildClaudeSubscriptionSessionBeforeRetry).not.toHaveBeenCalled();
    expect(retryLastError).not.toHaveBeenCalled();
  });

  it('retries the captured queue head with the staged switch revision', async () => {
    const failedModelPickerRecoveryRef: { current: { nonce: number; sessionId: string; recoveryClientId: string } | null } = { current: null };
    const currentRecoveryClientId: string | null = 'user-1';
    const openModelPicker = vi.fn(() => 1);
    const handleOpenFailedModelPicker = sessionCallback('handleOpenFailedModelPicker', {
      failedModelPickerRecoveryRef,
      sessionId: 's1',
      getCurrentRecoveryClientId: () => currentRecoveryClientId,
      sharedTaskRecovery: { openModelPicker },
    });
    handleOpenFailedModelPicker();

    const rebuildClaudeSubscriptionSessionBeforeRetry = vi.fn(async () => {});
    const retryLastError = vi.fn(async () => {});
    const handleModelPickerSelectionApplied = sessionCallback('handleModelPickerSelectionApplied', {
      failedModelPickerRecoveryRef,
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

    await handleModelPickerSelectionApplied({ requestNonce: 1, expectedSwitchRevision: 3 });

    expect(retryLastError).toHaveBeenCalledWith('user-1', {
      expectedQueueHeadClientId: 'user-1',
      expectedSwitchRevision: 3,
    });
  });

  it('ignores stale or missing picker nonces without clearing a newer recovery request', async () => {
    const failedModelPickerRecoveryRef: { current: { nonce: number; sessionId: string; recoveryClientId: string } | null } = {
      current: { nonce: 2, sessionId: 's1', recoveryClientId: 'user-1' },
    };
    const rebuildClaudeSubscriptionSessionBeforeRetry = vi.fn(async () => {});
    const retryLastError = vi.fn(async () => {});
    const handleModelPickerSelectionApplied = sessionCallback('handleModelPickerSelectionApplied', {
      failedModelPickerRecoveryRef,
      isSafetyRefusalOffer: false,
      isHistoryRecoveryPending: () => false,
      getCurrentRecoveryClientId: () => 'user-1',
      invalidateHistoryRecoveryNavigation: vi.fn(),
      rebuildClaudeSubscriptionSessionBeforeRetry,
      retryLastError,
      errorReason: 'model-context-usage-unknown',
      sessionId: 's1',
      makerChatStore: { getSnapshot: () => ({ inputRecovery: { kind: 'queue-head', clientId: 'user-1' } }) },
    });

    await handleModelPickerSelectionApplied({ expectedSwitchRevision: 2 });
    await handleModelPickerSelectionApplied({ requestNonce: 1, expectedSwitchRevision: 2 });

    expect(retryLastError).not.toHaveBeenCalled();
    expect(failedModelPickerRecoveryRef.current).toEqual({
      nonce: 2,
      sessionId: 's1',
      recoveryClientId: 'user-1',
    });

    await handleModelPickerSelectionApplied({ requestNonce: 2, expectedSwitchRevision: 5 });

    expect(retryLastError).toHaveBeenCalledExactlyOnceWith('user-1', {
      expectedQueueHeadClientId: 'user-1',
      expectedSwitchRevision: 5,
    });
    expect(failedModelPickerRecoveryRef.current).toBeNull();
  });

  it('clears failed picker recovery on idle close unless a selection is still pending', () => {
    const failedModelPickerRecoveryRef: { current: { nonce: number; sessionId: string; recoveryClientId: string } | null } = {
      current: { nonce: 3, sessionId: 's1', recoveryClientId: 'user-1' },
    };
    const clearFailedModelPickerRecoveryIfIdle = sessionCallback('clearFailedModelPickerRecoveryIfIdle', {
      sessionId: 's1',
      hasPendingAgentSwitchOperation: () => false,
      failedModelPickerRecoveryRef,
    });
    const updateSafetyRefusalEpisode = vi.fn();
    const handleModelPickerIdleClose = sessionCallback('handleModelPickerIdleClose', {
      clearFailedModelPickerRecoveryIfIdle,
      triggerPendingSafetySwitchRetry: () => false,
      sessionId: 's1',
      hasPendingAgentSwitchOperation: () => false,
      updateSafetyRefusalEpisode,
      disarmSafetyRefusalAutoRetry,
    });

    handleModelPickerIdleClose({ hasPendingSelection: true, requestNonce: 3 });
    expect(failedModelPickerRecoveryRef.current).toEqual({
      nonce: 3,
      sessionId: 's1',
      recoveryClientId: 'user-1',
    });
    expect(updateSafetyRefusalEpisode).not.toHaveBeenCalled();

    handleModelPickerIdleClose({ hasPendingSelection: false, requestNonce: 2 });
    expect(failedModelPickerRecoveryRef.current).toEqual({
      nonce: 3,
      sessionId: 's1',
      recoveryClientId: 'user-1',
    });

    handleModelPickerIdleClose({ hasPendingSelection: false, requestNonce: 3 });
    expect(failedModelPickerRecoveryRef.current).toBeNull();
    expect(updateSafetyRefusalEpisode).toHaveBeenCalledTimes(2);
  });

  it('does not retry when the active session changes or pending recovery is cleared before switch settles', async () => {
    const failedModelPickerRecoveryRef: { current: { nonce: number; sessionId: string; recoveryClientId: string } | null } = {
      current: { nonce: 4, sessionId: 's1', recoveryClientId: 'user-1' },
    };
    const rebuildClaudeSubscriptionSessionBeforeRetry = vi.fn(async () => {});
    const retryLastError = vi.fn(async () => {});
    const handleOnSwitchedSession = sessionCallback('handleModelPickerSelectionApplied', {
      failedModelPickerRecoveryRef,
      isSafetyRefusalOffer: false,
      isHistoryRecoveryPending: () => false,
      getCurrentRecoveryClientId: () => 'user-1',
      invalidateHistoryRecoveryNavigation: vi.fn(),
      rebuildClaudeSubscriptionSessionBeforeRetry,
      retryLastError,
      errorReason: 'model-context-usage-unknown',
      sessionId: 's2',
      makerChatStore: { getSnapshot: () => ({ inputRecovery: { kind: 'queue-head', clientId: 'user-1' } }) },
    });

    await handleOnSwitchedSession({ requestNonce: 4, expectedSwitchRevision: 8 });
    expect(rebuildClaudeSubscriptionSessionBeforeRetry).not.toHaveBeenCalled();
    expect(retryLastError).not.toHaveBeenCalled();
    expect(failedModelPickerRecoveryRef.current).toBeNull();

    const handleModelPickerSelectionApplied = sessionCallback('handleModelPickerSelectionApplied', {
      failedModelPickerRecoveryRef,
      isSafetyRefusalOffer: false,
      isHistoryRecoveryPending: () => false,
      getCurrentRecoveryClientId: () => 'user-1',
      invalidateHistoryRecoveryNavigation: vi.fn(),
      rebuildClaudeSubscriptionSessionBeforeRetry,
      retryLastError,
      errorReason: 'model-context-usage-unknown',
      sessionId: 's1',
      makerChatStore: { getSnapshot: () => ({ inputRecovery: { kind: 'queue-head', clientId: 'user-1' } }) },
    });

    await handleModelPickerSelectionApplied({ requestNonce: 4, expectedSwitchRevision: 8 });
    expect(rebuildClaudeSubscriptionSessionBeforeRetry).not.toHaveBeenCalled();
    expect(retryLastError).not.toHaveBeenCalled();
  });

  it('forwards pendingSwitchRevision from plugin engine cross-engine switch', async () => {
    const onSwitchStaged = vi.fn();
    const finishSwitch = vi.fn();
    const switchSessionAgent = vi.fn(async () => ({
      switched: false,
      agentKind: 'acp',
      model: 'grok-4',
      engineReady: true,
      deferred: true,
      pendingSwitchRevision: 19,
    }));
    const handlePluginEngineSwitchSelect = sessionCallback('handlePluginEngineSwitchSelect', {
      sessionId: 's1',
      session: { providerId: 'openai', agentKind: 'codex' },
      pluginEngineSwitchEligible: true,
      remoteWritesBlocked: false,
      hasPendingAgentSendDispatch: () => false,
      hasPendingAgentSwitchOperation: () => false,
      beginAgentSwitchOperation: () => finishSwitch,
      pluginEngineDeviceId: null,
      pluginEngineTask: false,
      runningSessionPluginEngineChoice: null,
      activeSessionPluginEngineChoice: null,
      pluginEngineAgentDeviceId: null,
      switchablePluginEngines: [],
      isSamePluginEngineChoice: () => false,
      resolvePluginEngineSessionSwitchEffort: () => undefined,
      resolvePluginEngineSessionSwitchFastMode: () => undefined,
      makerApiForDevice: vi.fn(),
      makerApiFor: () => ({ switchSessionAgent }),
      makerChatStore: { getSnapshot: () => ({ agentStatus: { isRunning: false } }), getAgentSwitchIntent: () => null },
      handlePluginEngineModelSelect: vi.fn(),
      noteSafetyRefusalModelSwitched: vi.fn(),
      toast: { success: vi.fn(), error: vi.fn() },
      pluginEngineChoiceLabel: () => 'Grok',
      t: (key: string) => key,
      extractIpcError: () => null,
      mapIpcErrorToI18nKey: () => 'failed',
    });

    expect(
      await handlePluginEngineSwitchSelect(
        { providerId: 'acp-plugin:demo@xai', modelId: 'grok-4', deviceId: null },
        { onSwitchStaged },
      ),
    ).toBe(true);
    expect(onSwitchStaged).toHaveBeenCalledExactlyOnceWith(19);
    expect(finishSwitch).toHaveBeenCalledOnce();
  });

  it('reports onSelectionApplied on same-engine plugin model switch unless setModel is superseded or fails', async () => {
    const setModel = vi.fn();
    const handlePluginEngineModelSelect = sessionCallback('handlePluginEngineModelSelect', {
      sessionId: 's1',
      session: { providerId: 'acp-plugin:demo@xai', fastMode: false },
      pluginEngine: null,
      pluginEngineOnTaskComputer: true,
      readOnly: false,
      remoteWritesBlocked: false,
      hasPendingAgentSendDispatch: () => false,
      hasPendingAgentSwitchOperation: () => false,
      beginAgentSwitchOperation: () => vi.fn(),
      pluginEngineDeviceId: null,
      makerApiForDevice: vi.fn(),
      makerApiFor: () => ({ setModel }),
      resolvePluginEngineFastMode: () => false,
      noteSafetyRefusalModelSwitched: vi.fn(),
      refreshServerSession: vi.fn(),
      log: { warn: vi.fn() },
      modelSwitchErrorText: () => 'failed',
      toast: { error: vi.fn() },
      t: (key: string) => key,
    });

    const onSelectionApplied = vi.fn();
    setModel.mockResolvedValueOnce({ deferred: false, superseded: false });
    expect(await handlePluginEngineModelSelect('grok-4', 'high', undefined, { onSelectionApplied })).toBe(true);
    expect(onSelectionApplied).toHaveBeenCalledTimes(1);

    setModel.mockResolvedValueOnce({ deferred: true, superseded: false });
    expect(await handlePluginEngineModelSelect('grok-4', 'high', undefined, { onSelectionApplied })).toBe(true);
    expect(onSelectionApplied).toHaveBeenCalledTimes(2);

    setModel.mockResolvedValueOnce({ deferred: false, superseded: true });
    expect(await handlePluginEngineModelSelect('grok-4', 'high', undefined, { onSelectionApplied })).toBe(false);
    expect(onSelectionApplied).toHaveBeenCalledTimes(2);

    setModel.mockRejectedValueOnce(new Error('model rejected'));
    expect(await handlePluginEngineModelSelect('grok-4', 'high', undefined, { onSelectionApplied })).toBe(false);
    expect(onSelectionApplied).toHaveBeenCalledTimes(2);

    const failedModelPickerRecoveryRef: { current: { nonce: number; sessionId: string; recoveryClientId: string } | null } = {
      current: { nonce: 6, sessionId: 's1', recoveryClientId: 'user-1' },
    };
    const retryLastError = vi.fn(async () => {});
    const handleModelPickerSelectionApplied = sessionCallback('handleModelPickerSelectionApplied', {
      failedModelPickerRecoveryRef,
      isSafetyRefusalOffer: false,
      isHistoryRecoveryPending: () => false,
      getCurrentRecoveryClientId: () => 'user-1',
      invalidateHistoryRecoveryNavigation: vi.fn(),
      rebuildClaudeSubscriptionSessionBeforeRetry: vi.fn(async () => {}),
      retryLastError,
      errorReason: 'model-context-usage-unknown',
      sessionId: 's1',
      makerChatStore: { getSnapshot: () => ({ inputRecovery: { kind: 'queue-head', clientId: 'user-1' } }) },
    });

    await handleModelPickerSelectionApplied({ requestNonce: 6, directSelectionApplied: true });
    expect(retryLastError).toHaveBeenCalledExactlyOnceWith('user-1');
  });

  it('retries an active-turn recovery after a directly applied selection but not a revision-bound one', async () => {
    const retryLastError = vi.fn(async () => {});
    const build = () => sessionCallback('handleModelPickerSelectionApplied', {
      failedModelPickerRecoveryRef: { current: { nonce: 7, sessionId: 's1', recoveryClientId: 'user-1' } },
      isSafetyRefusalOffer: false,
      isHistoryRecoveryPending: () => false,
      getCurrentRecoveryClientId: () => 'user-1',
      invalidateHistoryRecoveryNavigation: vi.fn(),
      rebuildClaudeSubscriptionSessionBeforeRetry: vi.fn(async () => {}),
      retryLastError,
      errorReason: 'model-context-usage-unknown',
      sessionId: 's1',
      makerChatStore: { getSnapshot: () => ({ inputRecovery: { kind: 'active-turn', item: { clientId: 'user-1' } } }) },
    });

    await build()({ requestNonce: 7, expectedSwitchRevision: 3 });
    expect(retryLastError).not.toHaveBeenCalled();

    await build()({ requestNonce: 7, directSelectionApplied: true });
    expect(retryLastError).toHaveBeenCalledExactlyOnceWith('user-1');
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
    const failedModelPickerRecoveryRef: { current: { nonce: number; sessionId: string; recoveryClientId: string } | null } = {
      current: { nonce: 1, sessionId: 's1', recoveryClientId: 'user-0' },
    };
    const handleLiveSwitchModelAndRetry = sessionCallback('handleLiveSwitchModelAndRetry', {
      sessionId: 's1',
      activeSafetyRefusalRef,
      canSwitchModelForSafetyRefusal: true,
      failedModelPickerRecoveryRef,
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
    expect(failedModelPickerRecoveryRef.current).toBeNull();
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
