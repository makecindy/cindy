import type { PreRunHookRunResult } from './types.js';

export const TRANSIENT_PRECHECK_ESCALATION_MS = 24 * 60 * 60 * 1000;

export const TRANSIENT_PRECHECK_STDERR_TOKENS = [
  'rate limit',
  'unexpected end of json input',
  'unexpected eof',
  'econnreset',
  'etimedout',
  'econnrefused',
  'ehostunreach',
  'enetunreach',
  'enetdown',
  'ehostdown',
  'econnaborted',
  'enotfound',
  'eai_again',
  'socket hang up',
  'tls handshake',
  'i/o timeout',
  'connection reset',
  'connection refused',
  'no route to host',
  'network is unreachable',
  'network is down',
  'host is down',
  'software caused connection abort',
  'cannot assign requested address',
  'proxyconnect tcp',
  'err_internet_disconnected',
  'err_network_changed',
  'err_connection_refused',
  'err_connection_reset',
  'err_connection_closed',
  'err_connection_aborted',
  'network error reaching github:',
  'could not resolve host',
  'temporary failure in name resolution',
  'http 502',
  'http 503',
  'http 504',
  '502 bad gateway',
  '503 service unavailable',
  '504 gateway timeout',
] as const;

export const PERSISTENT_PRECHECK_STDERR_TOKENS = [
  'unexpected eof while looking for',
  'syntax error',
  'unterminated quoted string',
] as const;

export const DECISIVE_PR_CHECK_DIAGNOSIS_KINDS = ['dns', 'timeout', 'auth', 'rate-limit'] as const;
export const TRANSIENT_PR_CHECK_DIAGNOSIS_KINDS = ['dns', 'timeout', 'rate-limit'] as const;

const DECISIVE_PR_CHECK_DIAGNOSIS_KIND_SET: ReadonlySet<string> = new Set(DECISIVE_PR_CHECK_DIAGNOSIS_KINDS);
const TRANSIENT_PR_CHECK_DIAGNOSIS_KIND_SET: ReadonlySet<string> = new Set(TRANSIENT_PR_CHECK_DIAGNOSIS_KINDS);

export interface TransientPrecheckOutageState {
  firstUnrecoveredFiredAt: number | null;
  lastEscalatedFiredAt: number | null;
}

export function isTransientPrecheckHookFailure(
  result: Pick<
    PreRunHookRunResult,
    'status' | 'aborted' | 'decision' | 'prCheckDiagnosis' | 'missingPlugin' | 'stderr'
  > | null | undefined,
): boolean {
  if (!result || result.decision !== 'block') return false;
  if (result.status === 'aborted' || result.aborted) return false;
  if (result.missingPlugin) return false;
  const diagnosis = result.prCheckDiagnosis;
  if (diagnosis && typeof diagnosis === 'object' && !Array.isArray(diagnosis)) {
    const kind = (diagnosis as { kind?: unknown }).kind;
    if (typeof kind === 'string' && DECISIVE_PR_CHECK_DIAGNOSIS_KIND_SET.has(kind)) {
      return TRANSIENT_PR_CHECK_DIAGNOSIS_KIND_SET.has(kind);
    }
  }
  if (typeof result.stderr !== 'string' || !result.stderr) return false;
  const lower = result.stderr.toLowerCase();
  if (PERSISTENT_PRECHECK_STDERR_TOKENS.some((token) => lower.includes(token))) return false;
  return TRANSIENT_PRECHECK_STDERR_TOKENS.some((token) => lower.includes(token));
}

export function shouldEscalateTransientPrecheckFailure(
  state: TransientPrecheckOutageState,
  now: number,
  thresholdMs = TRANSIENT_PRECHECK_ESCALATION_MS,
): boolean {
  const anchor = state.lastEscalatedFiredAt ?? state.firstUnrecoveredFiredAt;
  if (anchor === null || !Number.isFinite(anchor)) return false;
  return now - anchor >= thresholdMs;
}
