import { isCredentialModeSwitchBusyError } from '../maker-host/codex-credential-switch.js';
import { ScheduledModelSelectionApplyError, ScheduledModelSelectionBusyError, type ScheduledModelSelection } from './scheduledModelSelection.js';
import type { ApplySessionRuntimeSelection } from './sessionRuntimeSelectionApply.js';

export function runtimeSelectionRequiresModelWindowConfirmation(result: {
  contextWindowConfirmationRequired?: number;
  contextTokensForConfirmation?: number;
}): boolean {
  return result.contextWindowConfirmationRequired !== undefined || result.contextTokensForConfirmation !== undefined;
}

export async function applyScheduledRuntimeModelSelection(
  applyRuntimeSelection: ApplySessionRuntimeSelection,
  sessionId: string,
  route: ScheduledModelSelection,
  signal?: AbortSignal,
  assertModelCurrent?: () => void,
  options?: { restoring?: boolean },
): Promise<boolean | undefined> {
  if (signal?.aborted) throw new Error('Scheduled model selection aborted');
  const thinking = route.agentKind === 'pi' ? route.thinking : undefined;
  const result = await applyRuntimeSelection(sessionId, route.model, route.providerId,
    { effort: route.effort, fastMode: route.fastMode, ...(thinking !== undefined ? { thinking } : {}) },
    { source: 'user', configStaged: true, sessionLockHeld: true, applyingUserSelectionOnSend: true, assertScheduledModelCurrent: assertModelCurrent,
      ...(!options?.restoring ? { routeChangeAttribution: { by: 'scheduler' as const, reason: 'scheduled' } } : {}) }).catch(error => {
    if (isCredentialModeSwitchBusyError(error)) {
      throw new ScheduledModelSelectionBusyError('Scheduled model selection deferred', { cause: error });
    }
    throw error;
  });
  if (result.deferred) throw new ScheduledModelSelectionBusyError('Scheduled model selection deferred');
  if (result.superseded || runtimeSelectionRequiresModelWindowConfirmation(result)) {
    const targetWindow = result.contextWindowConfirmationRequired;
    const currentWindow = result.currentContextWindowForConfirmation;
    throw new ScheduledModelSelectionApplyError(
      route,
      result.superseded
        ? 'superseded'
        : typeof targetWindow === 'number' && typeof currentWindow === 'number' && currentWindow > 0 &&
          targetWindow >= currentWindow
          ? 'context-window-high-usage'
          : 'context-window-confirmation',
    );
  }
  return thinking;
}
