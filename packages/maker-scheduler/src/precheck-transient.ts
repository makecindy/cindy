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

export const TRANSIENT_PRECHECK_SPAWN_ERROR_CODES = [
  'etimedout',
  'eagain',
  'ebusy',
  'emfile',
  'enfile',
  'enomem',
  'econnreset',
  'epipe',
] as const;

const TRANSIENT_SPAWN_TAIL_PREFIXES = [' ', '(', '[', '=', ':'] as const;

const WORKDIR_UNAVAILABLE_RE =
  /(?:working directory does not exist|working directory is not a directory|working directory is not accessible|cannot access [\s\S]*working directory)/i;

export function isTransientPrecheckSpawnError(spawnError: string | null | undefined): boolean {
  if (typeof spawnError !== 'string' || !spawnError) return false;
  if (WORKDIR_UNAVAILABLE_RE.test(spawnError)) return false;
  const trimmed = spawnError.toLowerCase().replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
  if (!trimmed) return false;
  const tail = trimmed.replace(/[ .)\]]+$/, '');
  for (const code of TRANSIENT_PRECHECK_SPAWN_ERROR_CODES) {
    if (tail === code) return true;
    if (trimmed.startsWith(`${code}:`) || trimmed.startsWith(`error: ${code}:`)) return true;
    for (const prefix of TRANSIENT_SPAWN_TAIL_PREFIXES) {
      if (tail.endsWith(`${prefix}${code}`)) return true;
    }
  }
  return false;
}

export interface TransientPrecheckOutageState {
  firstUnrecoveredFiredAt: number | null;
  lastEscalatedFiredAt: number | null;
}

export function isTransientPrecheckHookFailure(
  result: (Pick<
    PreRunHookRunResult,
    'status' | 'aborted' | 'decision' | 'prCheckDiagnosis' | 'missingPlugin' | 'stderr'
  > & Partial<Pick<PreRunHookRunResult, 'spawnError'>>) | null | undefined,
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
  if (isTransientPrecheckSpawnError(result.spawnError)) {
    return true;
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

export const PERSISTENT_PRECHECK_BACKOFF_THRESHOLD = 3;

export const PERSISTENT_PRECHECK_BACKOFF_STEPS_MS = [
  15 * 60_000,
  30 * 60_000,
  60 * 60_000,
] as const;

export type PersistentPrecheckFailureCategory =
  | 'missing-plugin'
  | 'workdir-unavailable'
  | 'shell-syntax'
  | 'spawn-error'
  | 'command-not-found'
  | 'auth-config';

const SHELL_SYNTAX_ERROR_RE = /shell syntax error in command:/i;
const COMMAND_NOT_FOUND_RE =
  /(?:command not found|not recognized as an internal or external command|cannot find module|err_module_not_found|no such file or directory)/i;
const AUTH_CONFIG_ERROR_RE =
  /(?:not logged into any github hosts|gh auth login|bad credentials|authentication required|invalid token|missing [a-z0-9_-]*token)/i;

export function classifyPersistentPrecheckHookFailure(
  result: Pick<
    PreRunHookRunResult,
    | 'automationHost'
    | 'status'
    | 'aborted'
    | 'timedOut'
    | 'decision'
    | 'exitCode'
    | 'prCheckDiagnosis'
    | 'missingPlugin'
    | 'spawnError'
    | 'error'
    | 'stderr'
  > | null | undefined,
): PersistentPrecheckFailureCategory | null {
  if (!result || result.decision !== 'block') return null;
  if (result.automationHost?.hostOnly === true) return null;
  if (result.status === 'aborted' || result.aborted) return null;
  if (result.status === 'timed_out' || result.timedOut) return null;
  if (isTransientPrecheckHookFailure(result)) return null;
  if (result.missingPlugin) return 'missing-plugin';

  const diagnosis = result.prCheckDiagnosis;
  if (diagnosis && typeof diagnosis === 'object' && !Array.isArray(diagnosis)) {
    if ((diagnosis as { kind?: unknown }).kind === 'auth') return 'auth-config';
  }

  const combined = [result.spawnError, result.error, result.stderr]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join('\n');
  const lower = combined.toLowerCase();

  if (WORKDIR_UNAVAILABLE_RE.test(combined)) return 'workdir-unavailable';
  if (
    SHELL_SYNTAX_ERROR_RE.test(combined) ||
    PERSISTENT_PRECHECK_STDERR_TOKENS.some((token) => lower.includes(token))
  ) {
    return 'shell-syntax';
  }
  if (typeof result.spawnError === 'string' && result.spawnError.trim().length > 0) {
    return 'spawn-error';
  }
  if (result.exitCode === 127 || COMMAND_NOT_FOUND_RE.test(combined)) {
    return 'command-not-found';
  }
  if (AUTH_CONFIG_ERROR_RE.test(combined)) {
    return 'auth-config';
  }
  return null;
}

export function computePersistentPrecheckBackoffMs(
  consecutiveCount: number,
  maxAheadMs = 24 * 60 * 60_000,
): number | undefined {
  if (!Number.isFinite(consecutiveCount) || consecutiveCount < PERSISTENT_PRECHECK_BACKOFF_THRESHOLD) {
    return undefined;
  }
  const index = Math.min(
    Math.floor(consecutiveCount) - PERSISTENT_PRECHECK_BACKOFF_THRESHOLD,
    PERSISTENT_PRECHECK_BACKOFF_STEPS_MS.length - 1,
  );
  return Math.min(PERSISTENT_PRECHECK_BACKOFF_STEPS_MS[index]!, maxAheadMs);
}
