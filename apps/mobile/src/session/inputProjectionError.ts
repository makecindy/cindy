import { isCodexResumeNotReadyProjectionError } from '@cindy/maker-shared/agent-input-projection';
import type { InputProjection } from './types';

export const PI_IMAGE_INPUT_UNSUPPORTED_MARKER = '[PI_IMAGE_INPUT_UNSUPPORTED]';
export const MODEL_IMAGE_INPUT_UNSUPPORTED_MARKER = '[MODEL_IMAGE_INPUT_UNSUPPORTED]';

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
  | 'message.queue.modelImageInputUnsupported';

export function inputProjectionErrorI18nKey(
  error: string,
  projection?: Pick<InputProjection, 'recovery' | 'pendingQueue'>,
): InputProjectionErrorI18nKey | null {
  if (isCodexResumeNotReadyProjectionError(error)) return 'message.queue.codexResumeNotReady';
  if (isPiImageInputUnsupportedProjectionError(error)) return 'message.queue.piImageInputUnsupported';
  if (isModelImageInputUnsupportedProjectionError(error)) return 'message.queue.modelImageInputUnsupported';
  const recovery = projection?.recovery;
  const head = projection?.pendingQueue?.[0];
  if (head?.clientId && recovery && typeof recovery === 'object'
    && 'kind' in recovery && recovery.kind === 'queue-head'
    && 'clientId' in recovery && recovery.clientId === head.clientId
    && /^LAZY_CREATE_FAILED: pi rpc timeout after \d+ms: switch_session$/.test(error)) {
    return 'message.queue.piRestoreTimeoutQueued';
  }
  return null;
}
