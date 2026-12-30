import { ACP_IMAGE_PROMPT_TOO_LARGE, TurnDispatchRejectedError } from '@cindy/maker-core';
import { isProviderSafetyRefusalError } from '@cindy/maker-shared/error-redaction';
import { isImageInputUnsupportedError } from '../../shared/inputError.js';
import { isUndispatchedRemoteInput } from '../remote-agent/controller/runClient.js';
import { taskActionRevocationCode } from './taskActionAuthorization.js';

export const STEER_HANDOFF_PHASE = Symbol('steer-handoff-phase');

export interface SteerHandoffPhaseTracker {
  transactionEntered: boolean;
  engineHandoffEntered: boolean;
}

export type SteerFailureClassification =
  | 'stale-turn'
  | 'no-active-turn'
  | 'unsupported'
  | 'not-inserted-queue-allowed'
  | 'rejected'
  | 'uncertain';

const REJECTED_STEER_CODES = new Set([
  'PERMISSION_DENIED',
  'POLICY_BLOCKED',
  'CONTENT_BLOCKED',
  'FORBIDDEN',
  'STEER_REJECTED',
]);

const PRE_HANDOFF_NON_RETRYABLE_CODES = new Set([
  'PRECONDITION_FAILED',
  'INVALID_PARAMS',
  'NOT_FOUND',
  'STALE_INPUT',
  'ABORT_ERR',
]);

function unwrapErrorChain(err: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    if (chain.includes(current)) break;
    chain.push(current);
    if (typeof current === 'object' && 'cause' in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return chain;
}

function readErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function readErrorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  return typeof (err as { code?: unknown }).code === 'string'
    ? (err as { code: string }).code
    : undefined;
}

function isSingleSteerDeliveryUncertainError(err: unknown): boolean {
  if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'PI_RPC_TIMEOUT' && 'commandType' in err) {
    return err.commandType === 'steer' || err.commandType === 'prompt';
  }
  const msg = readErrorMessage(err);
  return /did not acknowledge within|delivery uncertain/i.test(msg)
    || /^(?:\[INTERNAL\] )?pi rpc timeout after \d+ms: (?:steer|prompt)$/.test(msg);
}

export function isSteerDeliveryUncertainError(err: unknown): boolean {
  return isSingleSteerDeliveryUncertainError(err);
}

function isExplicitlyQueueDisallowed(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'queueAllowed' in err
    && (err as { queueAllowed?: unknown }).queueAllowed === false;
}

function isRejectedSteerErrorEntry(entry: unknown, preEngineHandoff: boolean): boolean {
  const code = readErrorCode(entry);
  const name = entry instanceof Error ? entry.name : undefined;
  const msg = readErrorMessage(entry);
  const record = typeof entry === 'object' && entry !== null
    ? entry as { diagnostic?: unknown; sdkError?: unknown; codexErrorInfo?: unknown; reason?: unknown }
    : null;
  const preHandoffRejected = preEngineHandoff && (
    (code !== undefined && PRE_HANDOFF_NON_RETRYABLE_CODES.has(code))
    || name === 'AbortError'
    || /\[(?:PRECONDITION_FAILED|INVALID_PARAMS|NOT_FOUND|STALE_INPUT)\]/i.test(msg)
    || /session (?:is )?closed|closed session|input queue is closed/i.test(msg)
  );
  return (
    preHandoffRejected
    || (code !== undefined && REJECTED_STEER_CODES.has(code))
    || isExplicitlyQueueDisallowed(entry)
    || /\[(?:PERMISSION_DENIED|POLICY_BLOCKED|CONTENT_BLOCKED|FORBIDDEN|STEER_REJECTED)\]/i.test(msg)
    || Boolean(taskActionRevocationCode(entry))
    || (entry instanceof TurnDispatchRejectedError && entry.diagnostic === 'acp-image-prompt-too-large')
    || msg.includes(ACP_IMAGE_PROMPT_TOO_LARGE)
    || isImageInputUnsupportedError(entry)
    || record?.sdkError === 'content_filter'
    || record?.codexErrorInfo === 'cyberPolicy'
    || record?.codexErrorInfo === 'misalignmentPolicyViolation'
    || isProviderSafetyRefusalError(msg, typeof record?.reason === 'string' ? record.reason : undefined)
  );
}

export function steerRejectionMessage(
  err: unknown,
  opts?: { preEngineHandoff?: boolean },
): string {
  const preEngineHandoff = opts?.preEngineHandoff === true;
  for (const entry of unwrapErrorChain(err)) {
    if (isRejectedSteerErrorEntry(entry, preEngineHandoff)) {
      return readErrorMessage(entry);
    }
  }
  return readErrorMessage(err);
}

export function classifySteerFailure(
  err: unknown,
  opts?: { preEngineHandoff?: boolean },
): SteerFailureClassification {
  const preEngineHandoff = opts?.preEngineHandoff === true;
  const chain = unwrapErrorChain(err);

  for (const entry of chain) {
    if (isRejectedSteerErrorEntry(entry, preEngineHandoff)) {
      return 'rejected';
    }
  }

  for (const entry of chain) {
    const code = readErrorCode(entry);
    const msg = readErrorMessage(entry);
    if (code === 'STALE_TURN' || /\[STALE_TURN\]/i.test(msg)) {
      return 'stale-turn';
    }
  }

  for (const entry of chain) {
    const code = readErrorCode(entry);
    const msg = readErrorMessage(entry);
    const isClosed = /session (?:is )?closed|closed session|input queue is closed/i.test(msg);
    if (code === 'NO_ACTIVE_TURN' || (!isClosed && /\[NO_ACTIVE_TURN\]|no active .*turn|has no active turn/i.test(msg))) {
      return 'no-active-turn';
    }
  }

  for (const entry of chain) {
    const code = readErrorCode(entry);
    const name = entry instanceof Error ? entry.name : undefined;
    const msg = readErrorMessage(entry);
    if (
      name === 'NotSupportedError'
      || code === 'UNSUPPORTED_CAPABILITY'
      || code === 'STEER_UNSUPPORTED'
      || /\[UNSUPPORTED_CAPABILITY\]|does not support same-turn steer/i.test(msg)
    ) {
      return 'unsupported';
    }
  }

  for (const entry of chain) {
    const code = readErrorCode(entry);
    const record = typeof entry === 'object' && entry !== null
      ? entry as { queueAllowed?: unknown }
      : null;
    if (
      (code === 'STEER_NOT_INSERTED' && record?.queueAllowed === true)
      || isUndispatchedRemoteInput(entry)
      || entry instanceof TurnDispatchRejectedError
      || code === 'TURN_DISPATCH_REJECTED'
    ) {
      return 'not-inserted-queue-allowed';
    }
  }

  return preEngineHandoff ? 'not-inserted-queue-allowed' : 'uncertain';
}
