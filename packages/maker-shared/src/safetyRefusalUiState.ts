export type SafetyRefusalSurface = 'live' | 'tail';

export interface SafetyRefusalActiveIdentity {
  surface: SafetyRefusalSurface;
  liveInstanceId: string | null;
  persistedMessageId: string | null;
}

export interface SafetyRefusalSwitchedModel {
  model: string;
  source?: 'staged-model-group';
  selectionKey?: string;
  stagedBindingSeen?: boolean;
}

export interface SafetyRefusalPendingAutoRetry {
  capturedRecoveryClientId: string | null;
  capturedTailRecoveryId?: string;
}

export interface SafetyRefusalEpisodeState {
  sessionId: string;
  surface: SafetyRefusalSurface;
  liveInstanceId: string | null;
  persistedMessageId: string | null;
  refusedCanonicalModel: string | null;
  switchedModel: SafetyRefusalSwitchedModel | null;
  pendingAutoRetry: SafetyRefusalPendingAutoRetry | null;
}

export interface SyncSafetyRefusalEpisodeInput {
  sessionId: string | null | undefined;
  active: SafetyRefusalActiveIdentity | null;
  persistedCanonicalModel: string | null;
  stagedSelectionKey: string | null;
  isBusyOrRunning: boolean;
}

export interface NoteSafetyRefusalModelSwitchInput {
  sessionId: string | null | undefined;
  active: SafetyRefusalActiveIdentity | null;
  fallbackRefusedCanonicalModel: string | null;
  modelId: string;
  source?: 'staged-model-group';
  selectionKey?: string;
}

export interface ArmSafetyRefusalAutoRetryInput {
  sessionId: string | null | undefined;
  active: SafetyRefusalActiveIdentity | null;
  fallbackRefusedCanonicalModel: string | null;
  capturedRecoveryClientId: string | null;
  capturedTailRecoveryId?: string;
}

function normalizeId(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function matchesActiveEpisode(
  prev: SafetyRefusalEpisodeState | null,
  sessionId: string,
  incomingSurface: SafetyRefusalSurface,
  incomingLiveId: string | null,
  incomingPersistedId: string | null,
): prev is SafetyRefusalEpisodeState {
  if (!prev || prev.sessionId !== sessionId) return false;

  if (
    prev.persistedMessageId !== null &&
    incomingPersistedId !== null &&
    prev.persistedMessageId !== incomingPersistedId
  ) {
    return false;
  }

  if (
    prev.liveInstanceId !== null &&
    incomingLiveId !== null &&
    prev.liveInstanceId !== incomingLiveId
  ) {
    return false;
  }

  if (prev.persistedMessageId !== null && incomingPersistedId === prev.persistedMessageId) {
    return true;
  }

  if (prev.liveInstanceId !== null && incomingLiveId === prev.liveInstanceId) {
    return true;
  }

  if (prev.surface === 'live' && incomingSurface === 'tail') {
    return prev.persistedMessageId === null && incomingPersistedId !== null;
  }

  if (prev.surface === 'live' && incomingSurface === 'live') {
    return prev.persistedMessageId === null && prev.liveInstanceId === null;
  }

  return false;
}

export function syncSafetyRefusalEpisode(
  prev: SafetyRefusalEpisodeState | null,
  input: SyncSafetyRefusalEpisodeInput,
): SafetyRefusalEpisodeState | null {
  if (!input.sessionId || !input.active) return null;
  const incomingLiveId = input.active.surface === 'live' ? normalizeId(input.active.liveInstanceId) : null;
  const incomingPersistedId = normalizeId(input.active.persistedMessageId);
  if (!matchesActiveEpisode(prev, input.sessionId, input.active.surface, incomingLiveId, incomingPersistedId)) {
    return {
      sessionId: input.sessionId,
      surface: input.active.surface,
      liveInstanceId: incomingLiveId,
      persistedMessageId: incomingPersistedId,
      refusedCanonicalModel: input.persistedCanonicalModel,
      switchedModel: null,
      pendingAutoRetry: null,
    };
  }

  const nextSurface = input.active.surface;
  const nextLiveInstanceId = prev.liveInstanceId ?? incomingLiveId;
  const nextPersistedMessageId = prev.persistedMessageId ?? incomingPersistedId;
  const nextRefusedCanonicalModel =
    prev.refusedCanonicalModel === null &&
    prev.switchedModel === null &&
    input.persistedCanonicalModel !== null
      ? input.persistedCanonicalModel
      : prev.refusedCanonicalModel;

  let nextSwitchedModel = prev.switchedModel;
  if (
    nextSwitchedModel &&
    nextSwitchedModel.source === 'staged-model-group' &&
    nextSwitchedModel.selectionKey
  ) {
    if (input.stagedSelectionKey === nextSwitchedModel.selectionKey) {
      if (!nextSwitchedModel.stagedBindingSeen) {
        nextSwitchedModel = { ...nextSwitchedModel, stagedBindingSeen: true };
      }
    } else if (
      nextSwitchedModel.stagedBindingSeen &&
      !input.isBusyOrRunning &&
      prev.pendingAutoRetry === null
    ) {
      nextSwitchedModel = null;
    }
  }

  if (
    nextSurface === prev.surface &&
    nextLiveInstanceId === prev.liveInstanceId &&
    nextPersistedMessageId === prev.persistedMessageId &&
    nextRefusedCanonicalModel === prev.refusedCanonicalModel &&
    nextSwitchedModel === prev.switchedModel
  ) {
    return prev;
  }

  return {
    ...prev,
    surface: nextSurface,
    liveInstanceId: nextLiveInstanceId,
    persistedMessageId: nextPersistedMessageId,
    refusedCanonicalModel: nextRefusedCanonicalModel,
    switchedModel: nextSwitchedModel,
  };
}

export function noteSafetyRefusalModelSwitchedInEpisode(
  prev: SafetyRefusalEpisodeState | null,
  input: NoteSafetyRefusalModelSwitchInput,
): SafetyRefusalEpisodeState | null {
  const trimmedModel = input.modelId.trim();
  if (!input.sessionId || !input.active || !trimmedModel) return prev;
  const incomingLiveId = input.active.surface === 'live' ? normalizeId(input.active.liveInstanceId) : null;
  const incomingPersistedId = normalizeId(input.active.persistedMessageId);
  const base: SafetyRefusalEpisodeState = matchesActiveEpisode(
    prev,
    input.sessionId,
    input.active.surface,
    incomingLiveId,
    incomingPersistedId,
  )
    ? prev
    : {
        sessionId: input.sessionId,
        surface: input.active.surface,
        liveInstanceId: incomingLiveId,
        persistedMessageId: incomingPersistedId,
        refusedCanonicalModel: input.fallbackRefusedCanonicalModel,
        switchedModel: null,
        pendingAutoRetry: null,
      };
  const nextSwitchedModel: SafetyRefusalSwitchedModel = {
    model: trimmedModel,
    ...(input.source ? { source: input.source } : {}),
    ...(input.selectionKey ? { selectionKey: input.selectionKey } : {}),
  };
  return {
    ...base,
    surface: input.active.surface,
    liveInstanceId: base.liveInstanceId ?? incomingLiveId,
    persistedMessageId: base.persistedMessageId ?? incomingPersistedId,
    switchedModel: nextSwitchedModel,
  };
}

export function clearStagedSafetyRefusalInEpisode(
  prev: SafetyRefusalEpisodeState | null,
  sessionId: string | null | undefined,
): SafetyRefusalEpisodeState | null {
  if (!prev || !sessionId || prev.sessionId !== sessionId) return prev;
  if (prev.switchedModel?.source !== 'staged-model-group') return prev;
  return {
    ...prev,
    switchedModel: null,
  };
}

export function armSafetyRefusalAutoRetry(
  prev: SafetyRefusalEpisodeState | null,
  input: ArmSafetyRefusalAutoRetryInput,
): SafetyRefusalEpisodeState | null {
  if (!input.sessionId || !input.active) return prev;
  const incomingLiveId = input.active.surface === 'live' ? normalizeId(input.active.liveInstanceId) : null;
  const incomingPersistedId = normalizeId(input.active.persistedMessageId);
  const base: SafetyRefusalEpisodeState = matchesActiveEpisode(
    prev,
    input.sessionId,
    input.active.surface,
    incomingLiveId,
    incomingPersistedId,
  )
    ? prev
    : {
        sessionId: input.sessionId,
        surface: input.active.surface,
        liveInstanceId: incomingLiveId,
        persistedMessageId: incomingPersistedId,
        refusedCanonicalModel: input.fallbackRefusedCanonicalModel,
        switchedModel: null,
        pendingAutoRetry: null,
      };
  const pendingAutoRetry: SafetyRefusalPendingAutoRetry = {
    capturedRecoveryClientId: input.capturedRecoveryClientId,
    ...(input.capturedTailRecoveryId !== undefined
      ? { capturedTailRecoveryId: input.capturedTailRecoveryId }
      : {}),
  };
  return {
    ...base,
    surface: input.active.surface,
    liveInstanceId: base.liveInstanceId ?? incomingLiveId,
    persistedMessageId: base.persistedMessageId ?? incomingPersistedId,
    pendingAutoRetry,
  };
}

export function disarmSafetyRefusalAutoRetry(
  prev: SafetyRefusalEpisodeState | null,
): SafetyRefusalEpisodeState | null {
  if (!prev || prev.pendingAutoRetry === null) return prev;
  return {
    ...prev,
    pendingAutoRetry: null,
  };
}

export function safetyRefusalRefusedCanonicalModel(
  episode: SafetyRefusalEpisodeState | null,
  sessionId: string | null | undefined,
  active: SafetyRefusalActiveIdentity | null,
  fallbackPersistedCanonicalModel: string | null,
): string | null {
  if (
    sessionId &&
    active &&
    matchesActiveEpisode(
      episode,
      sessionId,
      active.surface,
      active.surface === 'live' ? normalizeId(active.liveInstanceId) : null,
      normalizeId(active.persistedMessageId),
    )
  ) {
    return episode.refusedCanonicalModel;
  }
  return fallbackPersistedCanonicalModel;
}

export function effectiveSafetyRefusalModelId(
  episode: SafetyRefusalEpisodeState | null,
  sessionId: string | null | undefined,
  active: SafetyRefusalActiveIdentity | null,
  fallbackModelId: string | null,
): string | null {
  if (
    sessionId &&
    active &&
    matchesActiveEpisode(
      episode,
      sessionId,
      active.surface,
      active.surface === 'live' ? normalizeId(active.liveInstanceId) : null,
      normalizeId(active.persistedMessageId),
    ) &&
    episode.switchedModel
  ) {
    return episode.switchedModel.model;
  }
  return fallbackModelId;
}

export function hasSwitchedSafetyRefusalModel(
  episode: SafetyRefusalEpisodeState | null,
  sessionId: string | null | undefined,
  active: SafetyRefusalActiveIdentity | null,
  currentCanonicalModel: string | null,
): boolean {
  if (
    !sessionId ||
    !active ||
    !matchesActiveEpisode(
      episode,
      sessionId,
      active.surface,
      active.surface === 'live' ? normalizeId(active.liveInstanceId) : null,
      normalizeId(active.persistedMessageId),
    )
  ) {
    return false;
  }
  if (!currentCanonicalModel) return false;
  if (episode.refusedCanonicalModel) {
    return currentCanonicalModel !== episode.refusedCanonicalModel;
  }
  return episode.switchedModel !== null;
}
