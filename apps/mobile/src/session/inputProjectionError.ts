import {
  isCodexResumeNotReadyProjectionError,
  isWorkdirMissingProjectionError,
  readAgentInputTailRecovery,
} from '@cindy/maker-shared/agent-input-projection';
import { isAcpModelNotOfferedStartupError } from '@cindy/maker-shared/error-redaction';
import { isHiddenPendingQueueClientId } from '@cindy/maker-shared/queue';
import type { InputProjection } from './types';

export const PI_IMAGE_INPUT_UNSUPPORTED_MARKER = '[PI_IMAGE_INPUT_UNSUPPORTED]';
export const MODEL_IMAGE_INPUT_UNSUPPORTED_MARKER = '[MODEL_IMAGE_INPUT_UNSUPPORTED]';
const TARGET_MODEL_WINDOW_UNVERIFIED_RE =
  /^(?:\[PRECONDITION_FAILED\]\s*|PRECONDITION_FAILED:\s*)?target context window could not be verified(?: \([^()]*\))?; runtime selection was not changed(?!\w)/;
// Match confirmedSelectionModel in the host's modelSelectionDiagnosticsCore.
const DIAGNOSTIC_MODEL = String.raw`(?:\[redacted\]|[A-Za-z0-9][\w.-]*(?:/[A-Za-z0-9][\w.-]*)*(?::[A-Za-z0-9][\w.-]*)?)`;
const REMOTE_MODEL_WINDOW_REFUSAL_RE = new RegExp(
  String.raw`^(?:\[PRECONDITION_FAILED\]\s*|PRECONDITION_FAILED:\s*)?Cannot switch (?:from (${DIAGNOSTIC_MODEL}) )?to (${DIAGNOSTIC_MODEL})\. `
    + String.raw`(?:(The remote model catalog is stale)\. Select the previous model or retry after the catalog refreshes\.`
    + String.raw`|(?:The target context window could not be verified in the remote catalog|(The remote catalog could not be checked))\. `
    + String.raw`Select the previous model or one with a known context window\.)$`,
);

function modelWindowRefusal(error: string) {
  const text = error.trim();
  if (TARGET_MODEL_WINDOW_UNVERIFIED_RE.test(text)) {
    return { key: 'message.queue.targetModelWindowUnverified', from: null, to: null } as const;
  }
  const match = REMOTE_MODEL_WINDOW_REFUSAL_RE.exec(text);
  if (!match) return null;
  const [, from, to, stale, unchecked] = match;
  return {
    key: stale ? 'message.queue.remoteModelCatalogStale'
      : unchecked ? 'message.queue.remoteModelCatalogUnchecked' : 'message.queue.targetModelWindowUnverified',
    from: from === '[redacted]' ? null : from,
    to: to === '[redacted]' ? null : to,
  } as const;
}

export function isPiImageInputUnsupportedProjectionError(error: string): boolean {
  return error.includes(PI_IMAGE_INPUT_UNSUPPORTED_MARKER);
}

export function isModelImageInputUnsupportedProjectionError(error: string): boolean {
  return error.includes(MODEL_IMAGE_INPUT_UNSUPPORTED_MARKER);
}

export type InputProjectionErrorI18nKey =
  | 'message.queue.codexResumeNotReady'
  | 'message.queue.piRestoreTimeoutQueued'
  | 'models.unified.draftModelUnavailable'
  | 'message.queue.piImageInputUnsupported'
  | 'message.queue.modelImageInputUnsupported'
  | 'message.queue.targetModelWindowUnverified'
  | 'message.queue.remoteModelCatalogStale'
  | 'message.queue.remoteModelCatalogUnchecked'
  | 'message.queue.acpModelNotOffered'
  | 'message.queue.workdirMissing';

export function workdirBlockedQueueHeadClientId(
  projection: Pick<InputProjection, 'error' | 'recovery' | 'pendingQueue' | 'queueHoldPerMessage'>,
): string | null {
  const recovery = projection.recovery;
  if (
    !recovery || typeof recovery !== 'object' || !('kind' in recovery) || recovery.kind !== 'queue-head'
    || !('clientId' in recovery) || typeof recovery.clientId !== 'string' || !recovery.clientId
    || !isWorkdirMissingProjectionError(projection.error)
  ) return null;
  const head = projection.queueHoldPerMessage
    ? projection.pendingQueue.find((row) => row.held !== true)
    : projection.pendingQueue[0];
  return head?.clientId === recovery.clientId ? head.clientId : null;
}

type QueueErrorProjection = Pick<InputProjection, 'recovery' | 'pendingQueue' | 'queueHoldPerMessage' | 'tailRecovery'>
  & Partial<Pick<InputProjection, 'errorRetryText'>>;

export function inputProjectionErrorI18nKey(error: string, projection?: QueueErrorProjection): InputProjectionErrorI18nKey | null {
  return inputProjectionErrorNotice(error, projection).key;
}

export function inputProjectionErrorNotice(error: string, projection?: QueueErrorProjection): {
  key: InputProjectionErrorI18nKey | null;
  windowRefusal?: ReturnType<typeof modelWindowRefusal>;
} {
  if (isWorkdirMissingProjectionError(error)) return { key: 'message.queue.workdirMissing' };
  if (isCodexResumeNotReadyProjectionError(error)) return { key: 'message.queue.codexResumeNotReady' };
  if (isPiImageInputUnsupportedProjectionError(error)) return { key: 'message.queue.piImageInputUnsupported' };
  if (isModelImageInputUnsupportedProjectionError(error)) return { key: 'message.queue.modelImageInputUnsupported' };
  const windowRefusal = modelWindowRefusal(error);
  if (windowRefusal) return { key: windowRefusal.key, windowRefusal };
  if (isAcpModelNotOfferedStartupError(error)) return { key: 'message.queue.acpModelNotOffered' };
  const piCatalogMiss = /^LAZY_CREATE_FAILED: Model '[A-Za-z0-9][\w.-]*(?:\/[A-Za-z0-9][\w.-]*)*' is unavailable in the current Pi catalog\.(?: Choose a different model for this task\.)?(?![\s\S])/.test(error);
  const recovery = projection?.recovery;
  const queue: unknown = projection?.pendingQueue;
  if (Array.isArray(queue) && recovery && typeof recovery === 'object'
    && 'kind' in recovery && recovery.kind === 'queue-head'
    && 'clientId' in recovery && recovery.clientId
    && (piCatalogMiss || /^(?:LAZY_CREATE_FAILED|REHYDRATE_FAILED): pi rpc timeout after \d+ms: switch_session$/.test(error))) {
    const failedIndex = queue.findIndex(row => row?.clientId === recovery.clientId);
    const onlyHeldInFront = queue.slice(0, failedIndex)
      .every(row => projection?.queueHoldPerMessage === true && row?.held === true);
    if (failedIndex >= 0 && onlyHeldInFront) {
      if (!piCatalogMiss) return { key: 'message.queue.piRestoreTimeoutQueued' };
      const tail = readAgentInputTailRecovery(projection?.tailRecovery);
      if (tail?.action === 'retry' && tail.targetClientId === recovery.clientId
        && !queue.some((row, index) => index !== failedIndex && row?.clientId === recovery.clientId)
        && !isHiddenPendingQueueClientId(recovery.clientId) && !queue[failedIndex].held
        && typeof projection?.errorRetryText === 'string' && projection.errorRetryText.length > 0) {
        return { key: 'models.unified.draftModelUnavailable' };
      }
    }
  }
  return { key: null };
}
