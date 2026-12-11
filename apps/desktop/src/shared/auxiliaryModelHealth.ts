import type { DataOwnerPushStamp } from './dataOwnerPush';
import type { UtilityTextAttempt, UtilityTextAttemptReason } from './utilityTextResult';

export type AuxiliaryFailureReason = UtilityTextAttemptReason | 'permission_denied' | 'quota';
export function auxiliaryFailureReason(attempt?: UtilityTextAttempt): AuxiliaryFailureReason {
  if (!attempt) return 'request_failed';
  if (attempt.quotaExhausted) return 'quota';
  if (attempt.reason !== 'http_error') return attempt.reason;
  switch (attempt.httpStatus) {
    case 401: return 'not_authenticated';
    case 403: return 'permission_denied';
    case 404: return 'model_unavailable';
    case 405: return 'unsupported_transport';
    default: return 'http_error';
  }
}

export function auxiliaryNoticeOperation(source?: string, automaticTitle?: boolean) {
  switch (source) {
    case 'title': return automaticTitle ? 'auto-title' : 'title';
    case 'task-summary':
    case 'prompt-prediction':
    case 'working-status':
    case 'tool-loop-review':
      return source;
    default: return undefined;
  }
}

export type AuxiliaryNoticeOperation = NonNullable<ReturnType<typeof auxiliaryNoticeOperation>>;

export interface AuxiliaryDisplayError {
  reason: AuxiliaryFailureReason;
  httpStatus?: number;
  upstreamMessage?: string;
}

export interface AuxiliaryModelHealthSnapshot extends AuxiliaryDisplayError {
  ownerStamp: DataOwnerPushStamp;
  providerId: string;
  auxiliaryRef?: string;
  model: string;
  sessionId?: string;
  operation?: AuxiliaryNoticeOperation;
  noticeId?: number;
  status: 'monitoring' | 'warning' | 'isolated' | 'recovered';
  errorRevision?: number;
  lastErrorAt: number;
  failureCount: number;
  attemptCount: number;
  failureRate: number;
  switchedToBackup: boolean;
}

export type AuxiliaryModelHealthEvent = AuxiliaryModelHealthSnapshot & { notify?: boolean; removed?: boolean; conversationOnly?: boolean };

export type AuxiliaryModelIssue =
  | 'signed_out'
  | 'provider_disabled'
  | 'model_disabled'
  | 'payment_required'
  | 'no_credential'
  | 'unavailable';

export interface AuxiliaryModelHealthCandidate {
  ref: string;
  label: string;
  issue: AuxiliaryModelIssue;
}

export type AuxiliaryModelHealth =
  | { status: 'ok' }
  | {
    status: 'unavailable';
    kind: 'config';
    candidates: AuxiliaryModelHealthCandidate[];
    fallbackModel?: string;
    since: number;
  }
  | {
    status: 'unavailable';
    kind: 'runtime';
    fallbackModel?: string;
    since: number;
  };

export const AUXILIARY_MODEL_HEALTH_SECTION = 'auxiliary-model-health';

export const AUXILIARY_MODEL_SETTINGS_PATH = '/settings?tab=personalization&section=personalization.auxiliaryModels';

export function auxiliaryModelHealthFingerprint(health: AuxiliaryModelHealth): string | null {
  if (health.status === 'ok') return null;
  if (health.kind === 'runtime') return 'runtime';
  return `config:${health.candidates.map((candidate) => `${candidate.ref}=${candidate.issue}`).join('|')}`;
}
