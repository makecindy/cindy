import type { PreRunHookRunResult } from './types.js';

/** 瞬时前置检查故障（限流／超时／DNS／瞬时上游网络与截断响应）持续超过 1 天未恢复时，升级为正常未读失败提醒。 */
export const TRANSIENT_PRECHECK_ESCALATION_MS = 24 * 60 * 60 * 1000;

/**
 * 无结构化 `prCheckDiagnosis`（或诊断为 `unknown`）时，判定前置检查脚本遇到
 * 「瞬时外部网络／API 抖动」的小写 stderr 特征片段；与 SQLite `transientPrecheckFailureSql`
 * 共用同一份清单，避免两端漂移。不包含语法错误、认证失败、404 等需要人工介入的持久错误。
 */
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

/**
 * 能直接决定是否属于瞬时故障的结构化 `prCheckDiagnosis.kind`；与 SQLite 共用同一份清单。
 * `unknown` 不在此列（兼容层如 `cindy-github` 会把 TCP/路由断网映射为 wire `unknown`），
 * 交由下方 stderr 特征继续判断；`auth` 明确在此列且不在瞬时集合中，永不因 stderr 误静默。
 */
export const DECISIVE_PR_CHECK_DIAGNOSIS_KINDS = ['dns', 'timeout', 'auth', 'rate-limit'] as const;
export const TRANSIENT_PR_CHECK_DIAGNOSIS_KINDS = ['dns', 'timeout', 'rate-limit'] as const;

const DECISIVE_PR_CHECK_DIAGNOSIS_KIND_SET: ReadonlySet<string> = new Set(DECISIVE_PR_CHECK_DIAGNOSIS_KINDS);
const TRANSIENT_PR_CHECK_DIAGNOSIS_KIND_SET: ReadonlySet<string> = new Set(TRANSIENT_PR_CHECK_DIAGNOSIS_KINDS);

export interface TransientPrecheckOutageState {
  /** 当前未恢复的连续瞬时检查故障中，最早一次的 firedAt（ms）；无未恢复瞬时故障时为 null。 */
  firstUnrecoveredFiredAt: number | null;
  /** 当前未恢复的连续瞬时检查故障中，最近一次已升级提醒（非 transientQuiet）的 firedAt（ms）。 */
  lastEscalatedFiredAt: number | null;
}

/**
 * 判定一次被前置检查拦下的运行是否属于「可自动重试的瞬时外部故障」：
 * - 结构化 PR 诊断为 `rate-limit` / `timeout` / `dns` 直接判瞬时，`auth` 直接判非瞬时（不因 stderr 误静默）；
 * - 缺少插件（`missingPlugin`）或被取消（`aborted`）不静默；
 * - 无结构化 PR 诊断或诊断为 `unknown`（含 `cindy-github` 为兼容 5 枚举而降级的 TCP/路由断网）时，
 *   按 stderr 是否命中 `TRANSIENT_PRECHECK_STDERR_TOKENS` 判定。
 */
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

/**
 * 超过 1 天未恢复时升级为兜底提醒；升级后若故障仍持续，至多每 24 小时再提醒一次，
 * 避免无去重脚本每次触发都反复顶起任务。
 */
export function shouldEscalateTransientPrecheckFailure(
  state: TransientPrecheckOutageState,
  now: number,
  thresholdMs = TRANSIENT_PRECHECK_ESCALATION_MS,
): boolean {
  const anchor = state.lastEscalatedFiredAt ?? state.firstUnrecoveredFiredAt;
  if (anchor === null || !Number.isFinite(anchor)) return false;
  return now - anchor >= thresholdMs;
}
