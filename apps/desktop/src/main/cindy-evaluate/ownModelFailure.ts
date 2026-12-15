import type { UtilityTextFailure } from '../../shared/utilityTextResult.js';

export type EvaluationFailure = {
  ok: false;
  errorCode: string;
  message: string;
  retryable: boolean;
  outcomeKnown: boolean;
};

export function evaluationFailure(errorCode: string, message: string, retryable = false, outcomeKnown = true): EvaluationFailure {
  return { ok: false, errorCode, message, retryable, outcomeKnown };
}

const OWN_MODEL_NOT_SENT = new Set([
  'unsupported_transport',
  'agent_unavailable',
  'model_unavailable',
  'not_authenticated',
  'auth_probe_failed',
  'api_key_missing',
  'endpoint_missing',
]);

export function ownModelFailure(result: UtilityTextFailure): EvaluationFailure {
  const { attempts } = result;
  if (result.reason === 'no_candidate' || (attempts.length > 0 && attempts.every(attempt => attempt.status === 'skipped' || OWN_MODEL_NOT_SENT.has(attempt.reason)))) {
    return evaluationFailure('CONNECTION_UNAVAILABLE', '所选模型当前无法使用，请检查它的登录状态或凭证');
  }
  if (attempts.some(attempt => attempt.outputRejected || attempt.reason === 'empty_response') || result.reason === 'empty_response') {
    return evaluationFailure('BAD_MODEL_OUTPUT', '所选模型没有按题目给出概率，可重试或换用其他模型', true);
  }
  if (attempts.some(attempt => attempt.quotaExhausted)) return evaluationFailure('UPSTREAM_UNAVAILABLE', '所选模型的额度已用完');
  const unknown = result.reason === 'timeout' || attempts.some(attempt => attempt.reason === 'timeout' || attempt.reason === 'request_failed'
    || (attempt.reason === 'http_error' && attempt.httpStatus >= 500));
  const rejected = attempts.find(attempt => attempt.reason === 'http_error');
  if (!unknown && rejected?.reason === 'http_error') {
    return evaluationFailure('UPSTREAM_UNAVAILABLE', `所选模型拒绝了请求（HTTP ${rejected.httpStatus}）`, rejected.httpStatus === 429);
  }
  return evaluationFailure('SUBMISSION_OUTCOME_UNKNOWN', '所选模型的调用结果无法确认，请勿自动重提', false, false);
}
