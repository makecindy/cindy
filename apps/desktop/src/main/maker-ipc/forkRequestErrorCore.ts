import { remoteAgentErrorCode } from '@cindy/device-link';
import { extractForkErrorCode } from '@cindy/maker-shared/fork-request';
import { createIpcError, isIpcError } from '../../shared/ipc-errors.js';
import { sharedTaskRecoveryError, sharedTaskRecoveryFor, sharedTaskRecoveryReason, sharedTaskRecoveryStage } from '../../shared/sharedTaskRecovery.js';
import { isForkError } from '../maker-orchestration/sessionBranchCreationCore.js';

export function forkRequestIpcError(error: unknown, onFailure: (code: string | undefined) => void): Error {
  if (isIpcError(error) && !isForkError(error)) return error;
  const fields = error && typeof error === 'object' ? error as { code?: unknown; message?: unknown } : undefined;
  const code = typeof fields?.code === 'string' ? fields.code : undefined;
  const message = typeof fields?.message === 'string' ? fields.message : '';
  const diagnosticCode = extractForkErrorCode(Object.assign(new Error(message), { code }));
  onFailure(diagnosticCode && /^[A-Z][A-Z_]{0,63}$/.test(diagnosticCode) ? diagnosticCode : undefined);
  const retainedRecovery = sharedTaskRecoveryReason(message);
  const remote = remoteAgentErrorCode(message);
  if (remote && !retainedRecovery) return createIpcError('PRECONDITION_FAILED', `[${remote}] The native history is unavailable`);
  const recovery = retainedRecovery ?? sharedTaskRecoveryFor(message, 'share:');
  if (recovery || code === 'IPC_ERROR') {
    const safe = sharedTaskRecoveryError(sharedTaskRecoveryStage(message) ?? 'capability', recovery ?? 'unknown');
    return createIpcError('PRECONDITION_FAILED', safe.message);
  }
  if (code === 'SOURCE_NOT_FOUND' || code === 'MESSAGE_NOT_FOUND') return createIpcError('NOT_FOUND', 'The fork source is unavailable');
  if (code === 'NOT_USER_MESSAGE') return createIpcError('INVALID_PARAMS', 'Choose a user message or reply');
  if (code === 'UNSUPPORTED_HISTORY') return createIpcError('FORK_UNSUPPORTED_HISTORY', 'This history cannot be forked');
  if (code === 'CODEX_FORK_STATE_UNAVAILABLE') return createIpcError(code, message || 'The native history is unavailable');
  if (code === 'NO_PRIOR_ASSISTANT' || code === 'SOURCE_NEVER_RAN') return createIpcError(code, 'The native history is unavailable');
  return createIpcError('PRECONDITION_FAILED', 'Could not prepare this fork request');
}
