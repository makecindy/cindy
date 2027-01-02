import { AdmissionError } from '@cindy/maker-core/handover-error';
import { isProfileReleaseFailure } from '../../desktop/src/shared/ipc-errors.ts';
import { releaseFailure } from './agent/profile-hold.ts';

export class HostIpcOwnerScopeChangedError extends Error {}

export const STATUS_BY_CODE = Object.freeze({
  INVALID_PARAMS: 400,
  PERMISSION_DENIED: 403,
  NOT_FOUND: 404,
  HOOK_ENDPOINT_UNAVAILABLE: 503,
  PRECONDITION_FAILED: 409,
  WORKTREE_REFERENCES_UNVERIFIED: 409,
  WORKTREE_IN_USE: 409,
  WORKTREE_STATE_CHANGED: 409,
  CLOUD_COMPUTER_STATE_CHANGED: 409,
  OWNER_CHANGED: 409,
  LEARN_BUSY: 409,
  LEARN_INVALID_STATE: 409,
  UNSUPPORTED_CAPABILITY: 501,
  CREDENTIAL_SWITCH_BUSY: 409,
  MODEL_CONTEXT_USAGE_UNKNOWN: 409,
  MODEL_CONTEXT_LIMIT_SMALLER_WINDOW: 409,
  MODEL_CONTEXT_LIMIT_HIGH_USAGE: 409,
  MODEL_CATALOG_UNCONFIRMED: 409,
  MODEL_SELECTION_UNAVAILABLE: 409,
  MODEL_SWITCH_TASK_RUNNING: 409,
  MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN: 409,
  MODEL_WINDOW_PREPARATION_IN_PROGRESS: 409,
  MODEL_WINDOW_PROTECTION_UNAVAILABLE: 409,
  MODEL_WINDOW_REMOTE_REBUILD_UNSUPPORTED: 409,
  MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN: 409,
  PROFILE_LOCKED: 409,
  REAL_PROFILE_READ_DENIED: 403,
  NO_CHROMIUM: 409,
  NO_AUTH_DB: 409,
  COPY_FAILED: 409,
  HEADLESS_FORBIDDEN: 409,
  STOP_FAILED: 409,
  BROWSER_STATUS_UNAVAILABLE: 503,
  FOREIGN_AGENT_BROWSER: 409,
  APP_BOUND_ENCRYPTION_UNSUPPORTED: 409,
});

const CODED_ERROR = /^\[([A-Z][A-Z0-9_]*)\] ([\s\S]*)$/;

/**
 * A typed error's code and message, or null. Typed means all of: `error.code` is a string, the message
 * is `[CODE] message`, and the two codes are the same. An unfinished profile recovery
 * also retains its allowlisted reason and replaces diagnostic text with the safe message.
 *
 * @param {unknown} error
 * @returns {{ code: string, message: string, reason?: 'HOST_PROFILE_RELEASE_FAILED' } | null}
 */
export function parseTypedError(error) {
  if (error instanceof AdmissionError) {
    return { code: 'PRECONDITION_FAILED', message: error.message };
  }
  const code = typeof error?.code === 'string' ? error.code : null;
  const match = error instanceof Error ? CODED_ERROR.exec(error.message) : null;
  if (!code || !match || match[1] !== code) return null;
  return isProfileReleaseFailure(error) ? releaseFailure() : { code, message: match[2] };
}

/**
 * The status of a typed error whose code is in the table, or null (the caller's 500).
 *
 * @param {string} code
 * @returns {number | null}
 */
export function typedErrorStatus(code) {
  return Object.hasOwn(STATUS_BY_CODE, code) ? STATUS_BY_CODE[code] : null;
}
