/**
 * 账号用量受限识别 —— 纯函数,可独立单测。普通任务的限额自动续跑复用同一套判定。
 *
 * 被动检测:goal turn 以 error 收尾时,判断该错误是不是"账号/套餐限流"(rate limit /
 * quota),从而把状态置 `usageLimited`(可恢复、到点自动续)而非 `blocked`(真出错)。
 *
 * 两个 agent 的错误形状不同(见 maker-core translator):
 *  - Claude Code:error 事件带结构化 `data.sdkError`,限流时 = `'rate_limit'`。
 *    注意 `billing_error`(余额耗尽、无周期重置)**不算** usage limit —— 那是"去充值",
 *    保持 blocked 更合适。
 *  - Codex:error 事件带 `codexErrorInfo: 'usageLimitExceeded'`,另有 `data.message` 文本兜底。
 */

import { UPSTREAM_OVERLOAD_REASON } from '@cindy/maker-core';
import { isProviderSafetyRefusalError } from '@cindy/maker-shared/error-redaction';
import {
  extractUsageLimitRecoveryHint,
  isBillingDepletionError,
  isClaudeUsageLimitMessage,
  isGlmCycleQuotaExhausted,
  type UsageLimitRecoveryParseOptions,
  type UsageLimitResetSource,
} from '../../shared/usageLimitRecovery.js';
import {
  NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS,
  NETWORK_RECOVERY_MAX_WAIT_MS,
  NETWORK_RECOVERY_PROBE_BACKOFF_MS,
  classifyNetworkRecoveryReason,
} from '../maker-ipc/networkRecoveryAutoResume.js';

/** turn error 的 data 是否表示"账号用量/限流"。 */
export function classifyTurnUsageLimit(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const d = data as {
    sdkError?: unknown;
    reason?: unknown;
    message?: unknown;
    errorStatus?: unknown;
    usageLimit?: unknown;
    codexErrorInfo?: unknown;
  };
  const msg = typeof d.message === 'string' ? d.message : '';
  if (
    d.codexErrorInfo === 'cyberPolicy' ||
    d.codexErrorInfo === 'misalignmentPolicyViolation' ||
    d.sdkError === 'content_filter' ||
    isProviderSafetyRefusalError(msg, d.reason)
  ) {
    return false;
  }
  // 余额 / 计费耗尽要充值、不会周期重置,文案里带 quota 也不算(保持 blocked)。
  if (isBillingDepletionError(data)) return false;
  // 结构化 tag(权威)。
  if (d.sdkError === 'rate_limit') return true;
  if (d.codexErrorInfo === 'usageLimitExceeded' || d.codexErrorInfo === 'rateLimitExceeded') return true;
  if (d.reason === 'acp-usage-limit') return true;
  if (d.usageLimit === true) return true;
  if (d.errorStatus === 429 || d.errorStatus === 529) return true;
  // Codex / 兜底:文本匹配。
  if (isClaudeUsageLimitMessage(msg) || /rate.?limit|usage.?limit|quota|too\s*many\s*requests/i.test(msg)) {
    return true;
  }
  // 智谱 GLM Coding Plan 的周期额度文案(5 小时 / 每周窗口用尽)不是英文 rate limit 措辞,
  // 但同样是可恢复的账号额度上限。分钟级速率限制不命中(文案里没有周期窗口的说法)。
  return isGlmCycleQuotaExhausted(data);
}

/**
 * turn error 自带的结构化重置时刻(unix ms)。只有 Claude 订阅会话由 translator 从 SDK
 * `rate_limit_event` 带上,天然属于订阅账号,可直接使用。
 */
export function readStructuredUsageResetAt(data: unknown): number | null {
  if (!data || typeof data !== 'object') return null;
  const v = (data as { usageResetAt?: unknown }).usageResetAt;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

/**
 * turn error 给出的限额重置时刻(unix ms):先取结构化 `usageResetAt`,再从报错原文解析
 * (ChatGPT 订阅的 `resets_at` / `try again at 3:05 PM` / Pi 的 `Try again in ~N min` 等)。
 * 都没有时返回 null,调用方再退回账号快照。
 *
 * 只对订阅账号的会话调用:API key / Coding Plan / 网关等来源报错里的重试时刻是分钟级请求
 * 限流,不是周期额度重置。唯一的例外是智谱 GLM Coding Plan,走
 * `readGlmCodingPlanCycleResetAt`。
 */
export function readTurnUsageResetAt(
  data: unknown,
  nowMs = Date.now(),
  opts?: UsageLimitRecoveryParseOptions,
): number | null {
  return readTurnUsageReset(data, nowMs, opts)?.resetAtMs ?? null;
}

/**
 * 重置时刻 + 它来自哪条解析分支。
 *
 * 入口层靠 `source` 区分「本来就只对订阅账号生效」的分支(ISO / 数字偏移 / 相对时长等)
 * 与「不带时区的裸本地时刻」这条——后者是智谱 GLM Coding Plan 的唯一例外。
 */
export interface TurnUsageReset {
  resetAtMs: number;
  source: UsageLimitResetSource;
}

export function readTurnUsageReset(
  data: unknown,
  nowMs = Date.now(),
  opts?: UsageLimitRecoveryParseOptions,
): TurnUsageReset | null {
  const structured = readStructuredUsageResetAt(data);
  if (structured !== null) return { resetAtMs: structured, source: 'structured' };
  const hint = extractUsageLimitRecoveryHint(data, nowMs, opts);
  if (!hint || hint.resetAtMs === null) return null;
  return { resetAtMs: hint.resetAtMs, source: hint.resetAtSource ?? 'unknown' };
}

/**
 * 智谱 GLM Coding Plan 的周期额度例外 ——「Coding Plan 默认不采信报错原文里的时刻」的唯一例外。
 *
 * 四个条件全满足才给时刻：
 *  - 本轮实际用的来源是 GLM Coding Plan（API key，没有 `auth.native`）；
 *  - 报错原文表明周期额度用尽（5 小时 / 每周窗口），不是分钟级速率限制；
 *  - 时刻来自「不带时区的裸本地时刻」这条分支——其余分支本来就只对订阅账号生效；
 *  - 报错来自本机（本机时区可信），SSH / 远程 Agent 的原文不按本机时区理解。
 *
 * 不读账号快照：这条路径没有订阅账号窗口可言，也不改变账号快照的适用范围。
 */
export function readGlmCodingPlanCycleResetAt(
  data: unknown,
  nowMs: number,
  opts: { isGlmCodingPlan: boolean; localTimeZoneTrusted?: boolean },
): number | null {
  if (!opts.isGlmCodingPlan) return null;
  // 本机时区不可信(SSH / 远程 Agent)时报错来自那台机器,不带时区的时刻不按本机时区理解。
  if (opts.localTimeZoneTrusted === false) return null;
  if (!isGlmCycleQuotaExhausted(data)) return null;
  const reset = readTurnUsageReset(data, nowMs);
  return reset?.source === 'local-wall-clock' ? reset.resetAtMs : null;
}

/**
 * turn error 的 data 是否表示"上游模型服务没有可用容量"(Codex 的
 * `Selected model is at capacity` / Anthropic 的 529 overloaded)。
 *
 * **为什么要和 usage limit 分开**:两者都是可恢复的非终态,但恢复时机差几个数量级
 * ——限额要等账号周期重置(小时级,resetAt 由账号快照给),容量抖动通常几十秒就好。
 * 混在一起会各错一边:
 *  - 容量问题走限额通道时,`getAccountLimit` 根本不会报 limited → 拿不到 resetAt →
 *    目标停在 usageLimited 永远不自动续,只能手动 resume(529 此前正是这个下场);
 *  - 而 Codex 的 `at capacity` 连 usage limit 都匹配不上,直接被判 blocked。
 *
 * 判定与 maker-core 的 shared/overload-error.ts 语义一致(那份决定 agent 侧是否
 * 退避重投)。跨进程边界不共享代码,与本文件既有的 usage limit 判定同款惯例。
 */
export function classifyTurnOverload(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  if (isBillingDepletionError(data)) return false;
  const d = data as { message?: unknown; errorStatus?: unknown; codexErrorInfo?: unknown; reason?: unknown };
  // 结构化 tag 优先(与 maker-core 的 parseOverloadError 同序): Codex 的过载文案是
  // codex 二进制里硬编码的用户可见提示语, 随版本漂移; 只靠文案判定会在某次升级后
  // 静默失效, 而这条判定决定的是「60s 短窗口自动续跑」还是「判 blocked 交回用户」
  // —— 漏判等于把可自愈的容量抖动变成需要人工 resume 的死局。
  if (d.codexErrorInfo === 'serverOverloaded') return true;
  if (d.reason === UPSTREAM_OVERLOAD_REASON || d.reason === 'acp-overloaded') return true;
  if (d.errorStatus === 529) return true;
  const msg = typeof d.message === 'string' ? d.message : '';
  // `at capacity` 要求精确短语,避免误伤业务文案里的 capacity(缓存/队列容量)。
  // 大小写不敏感: 上游可能把短语放在句首(如 `Currently overloaded`)。
  return /\bat capacity\b|\boverloaded_error\b|\bcurrently overloaded\b/i.test(msg);
}

/**
 * 过载后自动续跑的等待窗口。
 *
 * agent 侧已经就地退避重投过(Codex 约 30 秒预算,Claude 由 SDK 负责),走到这里
 * 说明那一轮没扛过去。再等 1 分钟给第二次机会:容量抖动多数已恢复,区域性故障则
 * 由目标自身的 maxTurns 兜底止损——每次续跑照常计一轮,不会无限重试。
 */
export const OVERLOAD_RESUME_DELAY_MS = 60_000;

/**
 * 连续多少轮过载后停止自动续跑,转 blocked 交回用户。
 *
 * **不能依赖既有的三道预算护栏**:budgetTokens / maxTurns / noProgressLimit 各自
 * 只在用户设了对应上限时生效,而过载轮不产出 token、也不推进 noProgressStreak——
 * 没设上限的目标会每分钟续一轮直到天荒地老。3 轮 ≈ 3 分钟、约 15 次上游请求
 * (每轮含 agent 侧的 1 次投递 + 最多 4 次退避重投),足够穿过短时抖动;真正的
 * 区域性容量故障(2026-06-16 那次持续数十分钟)本就不该靠客户端硬扛。
 */
export const MAX_CONSECUTIVE_OVERLOAD_TURNS = 3;

/**
 * 过载置 usageLimited 时写入的 lastReason。
 *
 * 到点自动续跑要靠它区分「上游没容量」与「账号真限流」——两者共用同一个
 * usageLimited 状态与同一个 timer，但给用户的说法必须不同：账号从没被限流时
 * 报「额度已重置」是假信息。内存里的连续过载计数在进程重启后会丢，存档里的
 * lastReason 不会，所以判据以它为准。
 */
export const OVERLOAD_LAST_REASON = 'model service at capacity';

/**
 * 断网 / 代理不可达置 usageLimited 时写入的 lastReason。
 * 复用既有 usageLimited 存档状态与 timer；首次失败时刻和在线重试次数随 session_goals
 * 持久化（0172 迁移），重启后不会补回新的 24h 窗口或重试次数。
 */
export const NETWORK_OUTAGE_LAST_REASON = 'network unavailable';
export const GOAL_NETWORK_RECOVERY_BACKOFF_MS = NETWORK_RECOVERY_PROBE_BACKOFF_MS;
export const GOAL_NETWORK_RECOVERY_MAX_WAIT_MS = NETWORK_RECOVERY_MAX_WAIT_MS;
export const GOAL_NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS = NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS;

/** turn error 的 data 是否表示可等待网络恢复的断网 / 代理不可达 / 远端设备离线故障。 */
export function classifyTurnNetworkOutage(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const d = data as {
    message?: unknown;
    reason?: unknown;
    code?: unknown;
    sdkError?: unknown;
    errorStatus?: unknown;
    codexErrorInfo?: unknown;
    usageLimit?: unknown;
    toolLoop?: unknown;
    outputLimit?: unknown;
  };
  return (
    classifyNetworkRecoveryReason({
      message: typeof d.message === 'string' ? d.message : undefined,
      reason: typeof d.reason === 'string' ? d.reason : undefined,
      code: typeof d.code === 'string' ? d.code : undefined,
      sdkError: typeof d.sdkError === 'string' ? d.sdkError : undefined,
      errorStatus: typeof d.errorStatus === 'number' ? d.errorStatus : undefined,
      codexErrorInfo: typeof d.codexErrorInfo === 'string' ? d.codexErrorInfo : undefined,
      usageLimit: typeof d.usageLimit === 'boolean' ? d.usageLimit : undefined,
      toolLoop: d.toolLoop as never,
      outputLimit: d.outputLimit as never,
    }) !== null
  );
}
