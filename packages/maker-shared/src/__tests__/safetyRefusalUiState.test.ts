import { describe, expect, it } from 'vitest';
import {
  armSafetyRefusalAutoRetry,
  clearStagedSafetyRefusalInEpisode,
  disarmSafetyRefusalAutoRetry,
  effectiveSafetyRefusalModelId,
  hasSwitchedSafetyRefusalModel,
  noteSafetyRefusalModelSwitchedInEpisode,
  safetyRefusalRefusedCanonicalModel,
  syncSafetyRefusalEpisode,
  type SafetyRefusalActiveIdentity,
  type SafetyRefusalEpisodeState,
} from '../safetyRefusalUiState.js';

const live = (liveInstanceId: string | null, persistedMessageId: string | null): SafetyRefusalActiveIdentity => ({
  surface: 'live',
  liveInstanceId,
  persistedMessageId,
});

const tail = (persistedMessageId: string): SafetyRefusalActiveIdentity => ({
  surface: 'tail',
  liveInstanceId: null,
  persistedMessageId,
});

describe('safetyRefusalUiState', () => {
  it('preserves refused model, switched model, and pending auto-retry when persisted id arrives after model switch and live banner settles to tail card', () => {
    let episode: SafetyRefusalEpisodeState | null = syncSafetyRefusalEpisode(null, {
      sessionId: 's1',
      active: live('inst-1', null),
      persistedCanonicalModel: 'gpt-5.4',
      stagedSelectionKey: null,
      isBusyOrRunning: false,
    });
    expect(episode).toEqual({
      sessionId: 's1',
      surface: 'live',
      liveInstanceId: 'inst-1',
      persistedMessageId: null,
      refusedCanonicalModel: 'gpt-5.4',
      switchedModel: null,
      pendingAutoRetry: null,
    });

    episode = armSafetyRefusalAutoRetry(episode, {
      sessionId: 's1',
      active: live('inst-1', null),
      fallbackRefusedCanonicalModel: 'gpt-5.4',
      capturedRecoveryClientId: 'user-msg-1',
      capturedTailRecoveryId: 'rec-1',
    });
    episode = noteSafetyRefusalModelSwitchedInEpisode(episode, {
      sessionId: 's1',
      active: live('inst-1', null),
      fallbackRefusedCanonicalModel: 'gpt-5.4',
      modelId: 'claude-sonnet-4-6',
    });

    episode = syncSafetyRefusalEpisode(episode, {
      sessionId: 's1',
      active: live('inst-1', 'err-msg-42'),
      persistedCanonicalModel: 'claude-sonnet-4-6',
      stagedSelectionKey: null,
      isBusyOrRunning: false,
    });
    expect(episode).toEqual({
      sessionId: 's1',
      surface: 'live',
      liveInstanceId: 'inst-1',
      persistedMessageId: 'err-msg-42',
      refusedCanonicalModel: 'gpt-5.4',
      switchedModel: { model: 'claude-sonnet-4-6' },
      pendingAutoRetry: {
        capturedRecoveryClientId: 'user-msg-1',
        capturedTailRecoveryId: 'rec-1',
      },
    });
    expect(
      safetyRefusalRefusedCanonicalModel(episode, 's1', live('inst-1', 'err-msg-42'), 'claude-sonnet-4-6'),
    ).toBe('gpt-5.4');
    expect(
      effectiveSafetyRefusalModelId(episode, 's1', live('inst-1', 'err-msg-42'), 'claude-sonnet-4-6'),
    ).toBe('claude-sonnet-4-6');
    expect(
      hasSwitchedSafetyRefusalModel(episode, 's1', live('inst-1', 'err-msg-42'), 'claude-sonnet-4-6'),
    ).toBe(true);

    const settledToTail = syncSafetyRefusalEpisode(episode, {
      sessionId: 's1',
      active: tail('err-msg-42'),
      persistedCanonicalModel: 'claude-sonnet-4-6',
      stagedSelectionKey: null,
      isBusyOrRunning: false,
    });
    expect(settledToTail).toEqual({
      sessionId: 's1',
      surface: 'tail',
      liveInstanceId: 'inst-1',
      persistedMessageId: 'err-msg-42',
      refusedCanonicalModel: 'gpt-5.4',
      switchedModel: { model: 'claude-sonnet-4-6' },
      pendingAutoRetry: {
        capturedRecoveryClientId: 'user-msg-1',
        capturedTailRecoveryId: 'rec-1',
      },
    });
    expect(hasSwitchedSafetyRefusalModel(settledToTail, 's1', tail('err-msg-42'), 'claude-sonnet-4-6')).toBe(true);

    const sameReconnectLive = syncSafetyRefusalEpisode(settledToTail, {
      sessionId: 's1',
      active: live('inst-1', 'err-msg-42'),
      persistedCanonicalModel: 'claude-sonnet-4-6',
      stagedSelectionKey: null,
      isBusyOrRunning: false,
    });
    expect(sameReconnectLive?.refusedCanonicalModel).toBe('gpt-5.4');
    expect(sameReconnectLive?.switchedModel).toEqual({ model: 'claude-sonnet-4-6' });

    const disarmed = disarmSafetyRefusalAutoRetry(sameReconnectLive);
    expect(disarmed?.pendingAutoRetry).toBeNull();
    expect(disarmed?.refusedCanonicalModel).toBe('gpt-5.4');
    expect(disarmed?.switchedModel).toEqual({ model: 'claude-sonnet-4-6' });
  });

  it('starts a fresh episode and locks same-model Retry when a new live refusal replaces an older tail card or previous live refusal without going inactive', () => {
    let episode: SafetyRefusalEpisodeState | null = syncSafetyRefusalEpisode(null, {
      sessionId: 's1',
      active: tail('err-1'),
      persistedCanonicalModel: 'gpt-5.4',
      stagedSelectionKey: null,
      isBusyOrRunning: false,
    });
    episode = noteSafetyRefusalModelSwitchedInEpisode(episode, {
      sessionId: 's1',
      active: tail('err-1'),
      fallbackRefusedCanonicalModel: 'gpt-5.4',
      modelId: 'claude-sonnet-4-6',
    });
    expect(hasSwitchedSafetyRefusalModel(episode, 's1', tail('err-1'), 'claude-sonnet-4-6')).toBe(true);

    expect(hasSwitchedSafetyRefusalModel(episode, 's1', live('inst-2', null), 'claude-sonnet-4-6')).toBe(false);
    expect(hasSwitchedSafetyRefusalModel(episode, 's1', live(null, null), 'claude-sonnet-4-6')).toBe(false);

    const afterTailToNewLive = syncSafetyRefusalEpisode(episode, {
      sessionId: 's1',
      active: live('inst-2', null),
      persistedCanonicalModel: 'claude-sonnet-4-6',
      stagedSelectionKey: null,
      isBusyOrRunning: false,
    });
    expect(afterTailToNewLive).toEqual({
      sessionId: 's1',
      surface: 'live',
      liveInstanceId: 'inst-2',
      persistedMessageId: null,
      refusedCanonicalModel: 'claude-sonnet-4-6',
      switchedModel: null,
      pendingAutoRetry: null,
    });
    expect(hasSwitchedSafetyRefusalModel(afterTailToNewLive, 's1', live('inst-2', null), 'claude-sonnet-4-6')).toBe(false);

    const switchedAgain = noteSafetyRefusalModelSwitchedInEpisode(afterTailToNewLive, {
      sessionId: 's1',
      active: live('inst-2', null),
      fallbackRefusedCanonicalModel: 'claude-sonnet-4-6',
      modelId: 'gemini-2.5-pro',
    });
    expect(hasSwitchedSafetyRefusalModel(switchedAgain, 's1', live('inst-2', null), 'gemini-2.5-pro')).toBe(true);

    expect(hasSwitchedSafetyRefusalModel(switchedAgain, 's1', live('inst-3', null), 'gemini-2.5-pro')).toBe(false);
    expect(hasSwitchedSafetyRefusalModel(switchedAgain, 's1', live(null, null), 'gemini-2.5-pro')).toBe(false);
    const afterLiveToNewLive = syncSafetyRefusalEpisode(switchedAgain, {
      sessionId: 's1',
      active: live('inst-3', null),
      persistedCanonicalModel: 'gemini-2.5-pro',
      stagedSelectionKey: null,
      isBusyOrRunning: false,
    });
    expect(afterLiveToNewLive).toEqual({
      sessionId: 's1',
      surface: 'live',
      liveInstanceId: 'inst-3',
      persistedMessageId: null,
      refusedCanonicalModel: 'gemini-2.5-pro',
      switchedModel: null,
      pendingAutoRetry: null,
    });

    const withPersistedId = syncSafetyRefusalEpisode(afterLiveToNewLive, {
      sessionId: 's1',
      active: live('inst-3', 'err-3'),
      persistedCanonicalModel: 'gemini-2.5-pro',
      stagedSelectionKey: null,
      isBusyOrRunning: false,
    });
    const switchedThird = noteSafetyRefusalModelSwitchedInEpisode(withPersistedId, {
      sessionId: 's1',
      active: live('inst-3', 'err-3'),
      fallbackRefusedCanonicalModel: 'gemini-2.5-pro',
      modelId: 'claude-opus-4-6',
    });
    const afterLivePersistedToUnpersistedNewLive = syncSafetyRefusalEpisode(switchedThird, {
      sessionId: 's1',
      active: live(null, null),
      persistedCanonicalModel: 'claude-opus-4-6',
      stagedSelectionKey: null,
      isBusyOrRunning: false,
    });
    expect(afterLivePersistedToUnpersistedNewLive).toEqual({
      sessionId: 's1',
      surface: 'live',
      liveInstanceId: null,
      persistedMessageId: null,
      refusedCanonicalModel: 'claude-opus-4-6',
      switchedModel: null,
      pendingAutoRetry: null,
    });
    expect(hasSwitchedSafetyRefusalModel(afterLivePersistedToUnpersistedNewLive, 's1', live(null, null), 'claude-opus-4-6')).toBe(false);
  });

  it('resets episode when refusal clears or a distinct persisted tail refusal replaces it', () => {
    let episode: SafetyRefusalEpisodeState | null = syncSafetyRefusalEpisode(null, {
      sessionId: 's1',
      active: tail('err-1'),
      persistedCanonicalModel: 'gpt-5.4',
      stagedSelectionKey: null,
      isBusyOrRunning: false,
    });
    episode = noteSafetyRefusalModelSwitchedInEpisode(episode, {
      sessionId: 's1',
      active: tail('err-1'),
      fallbackRefusedCanonicalModel: 'gpt-5.4',
      modelId: 'claude-sonnet-4-6',
    });
    expect(hasSwitchedSafetyRefusalModel(episode, 's1', tail('err-1'), 'claude-sonnet-4-6')).toBe(true);
    expect(hasSwitchedSafetyRefusalModel(episode, 's1', tail('err-2'), 'claude-sonnet-4-6')).toBe(false);

    const nextEpisode = syncSafetyRefusalEpisode(episode, {
      sessionId: 's1',
      active: tail('err-2'),
      persistedCanonicalModel: 'claude-sonnet-4-6',
      stagedSelectionKey: null,
      isBusyOrRunning: false,
    });
    expect(nextEpisode).toEqual({
      sessionId: 's1',
      surface: 'tail',
      liveInstanceId: null,
      persistedMessageId: 'err-2',
      refusedCanonicalModel: 'claude-sonnet-4-6',
      switchedModel: null,
      pendingAutoRetry: null,
    });
    expect(hasSwitchedSafetyRefusalModel(nextEpisode, 's1', tail('err-2'), 'claude-sonnet-4-6')).toBe(false);

    const cleared = syncSafetyRefusalEpisode(nextEpisode, {
      sessionId: 's1',
      active: null,
      persistedCanonicalModel: 'claude-sonnet-4-6',
      stagedSelectionKey: null,
      isBusyOrRunning: true,
    });
    expect(cleared).toBeNull();
  });

  it('locks Retry back when switching back to the refused model and does not backfill refused model after a switch', () => {
    const active = live('inst-1', null);
    let episode: SafetyRefusalEpisodeState | null = syncSafetyRefusalEpisode(null, {
      sessionId: 's1',
      active,
      persistedCanonicalModel: 'gpt-5.4',
      stagedSelectionKey: null,
      isBusyOrRunning: false,
    });
    episode = noteSafetyRefusalModelSwitchedInEpisode(episode, {
      sessionId: 's1',
      active,
      fallbackRefusedCanonicalModel: 'gpt-5.4',
      modelId: 'claude-sonnet-4-6',
    });
    expect(hasSwitchedSafetyRefusalModel(episode, 's1', active, 'claude-sonnet-4-6')).toBe(true);

    episode = noteSafetyRefusalModelSwitchedInEpisode(episode, {
      sessionId: 's1',
      active,
      fallbackRefusedCanonicalModel: 'gpt-5.4',
      modelId: 'gpt-5.4',
    });
    expect(hasSwitchedSafetyRefusalModel(episode, 's1', active, 'gpt-5.4')).toBe(false);

    let coldEpisode: SafetyRefusalEpisodeState | null = syncSafetyRefusalEpisode(null, {
      sessionId: 's2',
      active: live(null, null),
      persistedCanonicalModel: null,
      stagedSelectionKey: null,
      isBusyOrRunning: false,
    });
    coldEpisode = noteSafetyRefusalModelSwitchedInEpisode(coldEpisode, {
      sessionId: 's2',
      active: live(null, null),
      fallbackRefusedCanonicalModel: null,
      modelId: 'claude-opus-4-6',
    });
    coldEpisode = syncSafetyRefusalEpisode(coldEpisode, {
      sessionId: 's2',
      active: live('inst-cold', 'err-cold'),
      persistedCanonicalModel: 'claude-opus-4-6',
      stagedSelectionKey: null,
      isBusyOrRunning: false,
    });
    expect(coldEpisode?.refusedCanonicalModel).toBeNull();
    expect(hasSwitchedSafetyRefusalModel(coldEpisode, 's2', live('inst-cold', 'err-cold'), 'claude-opus-4-6')).toBe(true);
  });

  it('latches staged Smart Routing switches, clears only on idle external loss or explicit staged detach, and never clears manual switches', () => {
    let episode: SafetyRefusalEpisodeState | null = syncSafetyRefusalEpisode(null, {
      sessionId: 's1',
      active: live('inst-1', null),
      persistedCanonicalModel: 'gpt-5.4',
      stagedSelectionKey: null,
      isBusyOrRunning: false,
    });
    episode = noteSafetyRefusalModelSwitchedInEpisode(episode, {
      sessionId: 's1',
      active: live('inst-1', null),
      fallbackRefusedCanonicalModel: 'gpt-5.4',
      modelId: 'claude-opus-4-6',
      source: 'staged-model-group',
      selectionKey: 'route:expert',
    });

    const beforeHostConfirms = syncSafetyRefusalEpisode(episode, {
      sessionId: 's1',
      active: live('inst-1', 'err-1'),
      persistedCanonicalModel: 'gpt-5.4',
      stagedSelectionKey: null,
      isBusyOrRunning: false,
    });
    expect(beforeHostConfirms?.switchedModel?.model).toBe('claude-opus-4-6');
    expect(beforeHostConfirms?.switchedModel?.stagedBindingSeen).toBeUndefined();

    const latched = syncSafetyRefusalEpisode(beforeHostConfirms, {
      sessionId: 's1',
      active: live('inst-1', 'err-1'),
      persistedCanonicalModel: 'gpt-5.4',
      stagedSelectionKey: 'route:expert',
      isBusyOrRunning: false,
    });
    expect(latched?.switchedModel?.stagedBindingSeen).toBe(true);

    const switchedToSecondStagedRoute = noteSafetyRefusalModelSwitchedInEpisode(latched, {
      sessionId: 's1',
      active: live('inst-1', 'err-1'),
      fallbackRefusedCanonicalModel: 'gpt-5.4',
      modelId: 'gemini-2.5-pro',
      source: 'staged-model-group',
      selectionKey: 'route:fast',
    });
    const whileOldRouteStillDisplayed = syncSafetyRefusalEpisode(switchedToSecondStagedRoute, {
      sessionId: 's1',
      active: live('inst-1', 'err-1'),
      persistedCanonicalModel: 'gpt-5.4',
      stagedSelectionKey: 'route:expert',
      isBusyOrRunning: false,
    });
    expect(whileOldRouteStillDisplayed?.switchedModel?.model).toBe('gemini-2.5-pro');

    const latchedSecond = syncSafetyRefusalEpisode(whileOldRouteStillDisplayed, {
      sessionId: 's1',
      active: live('inst-1', 'err-1'),
      persistedCanonicalModel: 'gpt-5.4',
      stagedSelectionKey: 'route:fast',
      isBusyOrRunning: false,
    });
    expect(latchedSecond?.switchedModel?.stagedBindingSeen).toBe(true);

    const whileBusy = syncSafetyRefusalEpisode(latchedSecond, {
      sessionId: 's1',
      active: live('inst-1', 'err-1'),
      persistedCanonicalModel: 'gpt-5.4',
      stagedSelectionKey: null,
      isBusyOrRunning: true,
    });
    expect(whileBusy?.switchedModel?.model).toBe('gemini-2.5-pro');

    const armed = armSafetyRefusalAutoRetry(latchedSecond, {
      sessionId: 's1',
      active: live('inst-1', 'err-1'),
      fallbackRefusedCanonicalModel: 'gpt-5.4',
      capturedRecoveryClientId: null,
    });
    const whileAutoRetryArmed = syncSafetyRefusalEpisode(armed, {
      sessionId: 's1',
      active: live('inst-1', 'err-1'),
      persistedCanonicalModel: 'gpt-5.4',
      stagedSelectionKey: null,
      isBusyOrRunning: false,
    });
    expect(whileAutoRetryArmed?.switchedModel?.model).toBe('gemini-2.5-pro');

    const afterExternalCancelWhenIdle = syncSafetyRefusalEpisode(latchedSecond, {
      sessionId: 's1',
      active: live('inst-1', 'err-1'),
      persistedCanonicalModel: 'gpt-5.4',
      stagedSelectionKey: null,
      isBusyOrRunning: false,
    });
    expect(afterExternalCancelWhenIdle?.switchedModel).toBeNull();

    const stagedAgain = noteSafetyRefusalModelSwitchedInEpisode(afterExternalCancelWhenIdle, {
      sessionId: 's1',
      active: live('inst-1', 'err-1'),
      fallbackRefusedCanonicalModel: 'gpt-5.4',
      modelId: 'claude-opus-4-6',
      source: 'staged-model-group',
      selectionKey: 'route:expert',
    });
    const locallyDetached = clearStagedSafetyRefusalInEpisode(stagedAgain, 's1');
    expect(locallyDetached?.switchedModel).toBeNull();

    const manualSwitched = noteSafetyRefusalModelSwitchedInEpisode(locallyDetached, {
      sessionId: 's1',
      active: live('inst-1', 'err-1'),
      fallbackRefusedCanonicalModel: 'gpt-5.4',
      modelId: 'claude-sonnet-4-6',
    });
    const detachDoesNotClearManual = clearStagedSafetyRefusalInEpisode(manualSwitched, 's1');
    expect(detachDoesNotClearManual?.switchedModel).toEqual({ model: 'claude-sonnet-4-6' });
  });
});
