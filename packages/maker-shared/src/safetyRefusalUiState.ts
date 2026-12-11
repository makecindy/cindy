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
  persistedMessageId: string | null;
  refusedCanonicalModel: string | null;
  switchedModel: SafetyRefusalSwitchedModel | null;
  pendingAutoRetry: SafetyRefusalPendingAutoRetry | null;
}

export interface SyncSafetyRefusalEpisodeInput {
  sessionId: string | null | undefined;
  isActive: boolean;
  persistedMessageId: string | null;
  persistedCanonicalModel: string | null;
  stagedSelectionKey: string | null;
  isBusyOrRunning: boolean;
}

export interface NoteSafetyRefusalModelSwitchInput {
  sessionId: string | null | undefined;
  isActive: boolean;
  persistedMessageId: string | null;
  fallbackRefusedCanonicalModel: string | null;
  modelId: string;
  source?: 'staged-model-group';
  selectionKey?: string;
}

export interface ArmSafetyRefusalAutoRetryInput {
  sessionId: string | null | undefined;
  isActive: boolean;
  persistedMessageId: string | null;
  fallbackRefusedCanonicalModel: string | null;
  capturedRecoveryClientId: string | null;
  capturedTailRecoveryId?: string;
}

function normalizePersistedId(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function matchesActiveEpisode(
  prev: SafetyRefusalEpisodeState | null,
  sessionId: string,
  incomingPersistedId: string | null,
): prev is SafetyRefusalEpisodeState {
  if (!prev || prev.sessionId !== sessionId) return false;
  if (prev.persistedMessageId !== null && incomingPersistedId !== null) {
    return prev.persistedMessageId === incomingPersistedId;
  }
  return true;
}

export function syncSafetyRefusalEpisode(
  prev: SafetyRefusalEpisodeState | null,
  input: SyncSafetyRefusalEpisodeInput,
): SafetyRefusalEpisodeState | null {
  if (!input.sessionId || !input.isActive) return null;
  const incomingPersistedId = normalizePersistedId(input.persistedMessageId);
  if (!matchesActiveEpisode(prev, input.sessionId, incomingPersistedId)) {
    return {
      sessionId: input.sessionId,
      persistedMessageId: incomingPersistedId,
      refusedCanonicalModel: input.persistedCanonicalModel,
      switchedModel: null,
      pendingAutoRetry: null,
    };
  }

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
    nextPersistedMessageId === prev.persistedMessageId &&
    nextRefusedCanonicalModel === prev.refusedCanonicalModel &&
    nextSwitchedModel === prev.switchedModel
  ) {
    return prev;
  }

  return {
    ...prev,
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
  if (!input.sessionId || !input.isActive || !trimmedModel) return prev;
  const incomingPersistedId = normalizePersistedId(input.persistedMessageId);
  const base: SafetyRefusalEpisodeState = matchesActiveEpisode(prev, input.sessionId, incomingPersistedId)
    ? prev
    : {
        sessionId: input.sessionId,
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
  if (!input.sessionId || !input.isActive) return prev;
  const incomingPersistedId = normalizePersistedId(input.persistedMessageId);
  const base: SafetyRefusalEpisodeState = matchesActiveEpisode(prev, input.sessionId, incomingPersistedId)
    ? prev
    : {
        sessionId: input.sessionId,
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
  isActive: boolean,
  persistedMessageId: string | null,
  fallbackPersistedCanonicalModel: string | null,
): string | null {
  if (
    sessionId &&
    isActive &&
    matchesActiveEpisode(episode, sessionId, normalizePersistedId(persistedMessageId))
  ) {
    return episode.refusedCanonicalModel;
  }
  return fallbackPersistedCanonicalModel;
}

export function effectiveSafetyRefusalModelId(
  episode: SafetyRefusalEpisodeState | null,
  sessionId: string | null | undefined,
  isActive: boolean,
  persistedMessageId: string | null,
  fallbackModelId: string | null,
): string | null {
  if (
    sessionId &&
    isActive &&
    matchesActiveEpisode(episode, sessionId, normalizePersistedId(persistedMessageId)) &&
    episode.switchedModel
  ) {
    return episode.switchedModel.model;
  }
  return fallbackModelId;
}

export function hasSwitchedSafetyRefusalModel(
  episode: SafetyRefusalEpisodeState | null,
  sessionId: string | null | undefined,
  isActive: boolean,
  persistedMessageId: string | null,
  currentCanonicalModel: string | null,
): boolean {
  if (
    !sessionId ||
    !isActive ||
    !matchesActiveEpisode(episode, sessionId, normalizePersistedId(persistedMessageId))
  ) {
    return false;
  }
  if (!currentCanonicalModel) return false;
  if (episode.refusedCanonicalModel) {
    return currentCanonicalModel !== episode.refusedCanonicalModel;
  }
  return episode.switchedModel !== null;
}
