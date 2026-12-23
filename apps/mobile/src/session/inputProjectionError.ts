import {
  isCodexResumeNotReadyProjectionError,
  isWorkdirMissingProjectionError,
} from '@cindy/maker-shared/agent-input-projection';
import { isAcpModelNotOfferedStartupError } from '@cindy/maker-shared/error-redaction';
import type { InputProjection } from './types';

export const PI_IMAGE_INPUT_UNSUPPORTED_MARKER = '[PI_IMAGE_INPUT_UNSUPPORTED]';
export const MODEL_IMAGE_INPUT_UNSUPPORTED_MARKER = '[MODEL_IMAGE_INPUT_UNSUPPORTED]';
const TARGET_MODEL_WINDOW_UNVERIFIED_RE =
  /^(?:\[PRECONDITION_FAILED\]\s*|PRECONDITION_FAILED:\s*)?target context window could not be verified(?: \([^()]*\))?; runtime selection was not changed(?!\w)/;
const DIAGNOSTIC_MODEL = String.raw`(?:\[redacted\]|[A-Za-z0-9][\w.-]*(?:/[A-Za-z0-9][\w.-]*(?::[A-Za-z0-9][\w.-]*)?)?)`;
const REMOTE_MODEL_WINDOW_REFUSAL_RE = new RegExp(
  String.raw`^(?:\[PRECONDITION_FAILED\]\s*|PRECONDITION_FAILED:\s*)?Cannot switch (?:from ${DIAGNOSTIC_MODEL} )?to ${DIAGNOSTIC_MODEL}\. `
    + String.raw`(?:The remote model catalog is stale\. Select the previous model or retry after the catalog refreshes\.`
    + String.raw`|(?:The target context window could not be verified in the remote catalog|The remote catalog could not be checked)\. `
    + String.raw`Select the previous model or one with a known context window\.)$`,
);

function isTargetModelWindowUnverifiedError(error: string): boolean {
  const text = error.trim();
  return TARGET_MODEL_WINDOW_UNVERIFIED_RE.test(text) || REMOTE_MODEL_WINDOW_REFUSAL_RE.test(text);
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
  | 'message.queue.piImageInputUnsupported'
  | 'message.queue.modelImageInputUnsupported'
  | 'message.queue.targetModelWindowUnverified'
  | 'message.queue.acpModelNotOffered'
  | 'message.queue.workdirMissing';

export function inputProjectionErrorI18nKey(
  error: string,
  projection?: Pick<InputProjection, 'recovery' | 'pendingQueue' | 'queueHoldPerMessage'>,
): InputProjectionErrorI18nKey | null {
  if (isWorkdirMissingProjectionError(error)) return 'message.queue.workdirMissing';
  if (isCodexResumeNotReadyProjectionError(error)) return 'message.queue.codexResumeNotReady';
  if (isPiImageInputUnsupportedProjectionError(error)) return 'message.queue.piImageInputUnsupported';
  if (isModelImageInputUnsupportedProjectionError(error)) return 'message.queue.modelImageInputUnsupported';
  if (isTargetModelWindowUnverifiedError(error)) return 'message.queue.targetModelWindowUnverified';
  if (isAcpModelNotOfferedStartupError(error)) return 'message.queue.acpModelNotOffered';
  const recovery = projection?.recovery;
  const queue: unknown = projection?.pendingQueue;
  if (Array.isArray(queue) && recovery && typeof recovery === 'object'
    && 'kind' in recovery && recovery.kind === 'queue-head'
    && 'clientId' in recovery && recovery.clientId
    && /^(?:LAZY_CREATE_FAILED|REHYDRATE_FAILED): pi rpc timeout after \d+ms: switch_session$/.test(error)) {
    const failedIndex = queue.findIndex(row => row?.clientId === recovery.clientId);
    const onlyHeldInFront = queue.slice(0, failedIndex)
      .every(row => projection?.queueHoldPerMessage === true && row?.held === true);
    if (failedIndex >= 0 && onlyHeldInFront) return 'message.queue.piRestoreTimeoutQueued';
  }
  return null;
}
