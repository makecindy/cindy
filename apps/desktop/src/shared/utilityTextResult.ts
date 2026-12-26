import type { UtilityModelTransport } from './utilityModelProfiles';

export type UtilityTextAttemptReason =
  | 'unsupported_transport'
  | 'agent_unavailable'
  | 'model_unavailable'
  | 'not_authenticated'
  | 'auth_probe_failed'
  | 'api_key_missing'
  | 'endpoint_missing'
  | 'timeout'
  | 'empty_response'
  | 'http_error'
  | 'request_failed';

type UtilityTextAttemptBase = {
  providerId: string;
  auxiliaryRef?: string;
  model: string;
  transport: UtilityModelTransport;
  status: 'skipped' | 'failed';
  paused?: true;
  incompatibleInput?: true;
  outputRejected?: true;
};

export type UtilityTextAttempt =
  | (UtilityTextAttemptBase & {
    reason: 'http_error';
    httpStatus: number;
    quotaExhausted?: true;
  })
  | (UtilityTextAttemptBase & {
    reason: Exclude<UtilityTextAttemptReason, 'http_error'>;
    httpStatus?: never;
    quotaExhausted?: true;
  });

export type UtilityTextFailureReason =
  'no_candidate' | 'all_candidates_failed' | 'empty_response' | 'timeout';

export type UtilityTextFailure = {
  ok: false;
  reason: UtilityTextFailureReason;
  attempts: UtilityTextAttempt[];
};

export type UtilityTextSuccess = {
  ok: true;
  text: string;
  providerId: string;
  auxiliaryRef?: string;
  model: string;
  transport: UtilityModelTransport;
  attempts?: UtilityTextAttempt[];
};

export type UtilityTextResult = UtilityTextSuccess | UtilityTextFailure;
