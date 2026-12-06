import { describe, expect, it } from 'vitest';

import {
  MAX_CONSECUTIVE_OVERLOAD_TURNS,
  OVERLOAD_RESUME_DELAY_MS,
  classifyTurnOverload,
  classifyTurnUsageLimit,
  readGlmCodingPlanCycleResetAt,
  readStructuredUsageResetAt,
  readTurnUsageResetAt,
} from '../usageLimit';

describe('classifyTurnUsageLimit', () => {
  it('matches Claude structured sdkError rate_limit', () => {
    expect(classifyTurnUsageLimit({ sdkError: 'rate_limit', message: 'Too many requests' })).toBe(true);
  });

  it('does NOT match Claude billing_error (out of credit, no reset → stays blocked)', () => {
    expect(classifyTurnUsageLimit({ sdkError: 'billing_error', message: 'credit balance too low' })).toBe(false);
  });

  it('matches Codex rate-limit via message text (no structured tag)', () => {
    expect(classifyTurnUsageLimit({ message: 'rate limit reached, retry later' })).toBe(true);
    expect(classifyTurnUsageLimit({ message: 'usage limit exceeded' })).toBe(true);
    expect(classifyTurnUsageLimit({ message: 'quota exhausted' })).toBe(true);
    expect(classifyTurnUsageLimit({ message: 'HTTP 429: Too Many Requests' })).toBe(true);
  });

  it('matches a preserved non-secret rate-limit status after message redaction', () => {
    expect(classifyTurnUsageLimit({ message: 'Authorization: [REDACTED]', errorStatus: 429 })).toBe(true);
    expect(classifyTurnUsageLimit({ message: 'Authorization: [REDACTED]', errorStatus: 529 })).toBe(true);
  });

  it('matches a preserved quota marker after message redaction', () => {
    expect(classifyTurnUsageLimit({ message: 'Authorization: [REDACTED]', usageLimit: true })).toBe(true);
  });

  it('does NOT match ordinary errors', () => {
    expect(classifyTurnUsageLimit({ sdkError: 'server_error', message: 'boom' })).toBe(false);
    expect(classifyTurnUsageLimit({ message: 'tool failed: file not found' })).toBe(false);
  });

  it('handles non-object / empty input', () => {
    expect(classifyTurnUsageLimit(null)).toBe(false);
    expect(classifyTurnUsageLimit(undefined)).toBe(false);
    expect(classifyTurnUsageLimit('rate limit')).toBe(false);
    expect(classifyTurnUsageLimit({})).toBe(false);
  });
});

describe('classifyTurnOverload', () => {
  it('matches the Codex capacity rejection Codex itself never retries', () => {
    expect(
      classifyTurnOverload({ message: 'Selected model is at capacity. Please try a different model.' }),
    ).toBe(true);
  });

  it('matches Anthropic 529 by status and by error code', () => {
    expect(classifyTurnOverload({ message: 'Authorization: [REDACTED]', errorStatus: 529 })).toBe(true);
    expect(classifyTurnOverload({ message: 'overloaded_error: Overloaded' })).toBe(true);
  });

  it('matches the upstream wording that only says the engine is overloaded', () => {
    // Kimi 在编码端点回的原文：既带 `rate limit exceeded` 又说明是服务过载。
    // 只认 `at capacity` / `overloaded_error` 时这里会落到限额通道，把 2 分钟冷却
    // 拉成 30 分钟（issue #7897）。
    expect(
      classifyTurnOverload({
        message: 'rate limit exceeded: The engine is currently overloaded, please try again later',
      }),
    ).toBe(true);
    expect(classifyTurnOverload({ message: 'The engine is currently overloaded' })).toBe(true);
    // 上游可能把短语放在句首, 大小写不敏感(与 maker-core / renderer 三处同步)。
    expect(classifyTurnOverload({ message: 'Currently overloaded, retry shortly' })).toBe(true);
  });

  it('does NOT match a real account rate limit (different recovery timing)', () => {
    // 限额要等账号周期重置(小时级),不能走过载的一分钟短窗口。
    expect(classifyTurnOverload({ sdkError: 'rate_limit', message: 'rate limit reached' })).toBe(false);
    expect(classifyTurnOverload({ message: 'HTTP 429: Too Many Requests', errorStatus: 429 })).toBe(false);
  });

  it('does NOT match implementation copy that merely contains "capacity"', () => {
    expect(classifyTurnOverload({ message: 'buffer capacity dropping → replayLossy' })).toBe(false);
    expect(classifyTurnOverload({ message: 'increase the cache capacity to 256' })).toBe(false);
  });

  it('does NOT match ordinary errors', () => {
    expect(classifyTurnOverload({ sdkError: 'server_error', message: 'boom' })).toBe(false);
    expect(classifyTurnOverload({ message: 'tool failed: file not found' })).toBe(false);
  });

  it('handles non-object / empty input', () => {
    expect(classifyTurnOverload(null)).toBe(false);
    expect(classifyTurnOverload(undefined)).toBe(false);
    expect(classifyTurnOverload('at capacity')).toBe(false);
    expect(classifyTurnOverload({})).toBe(false);
  });

  it('结构化 codexErrorInfo 命中时不依赖文案措辞', () => {
    // 这条锁的是「codex 改了过载文案后 goal 侧仍能自动续跑」。message 故意完全不含
    // `at capacity`：只认文案时这里会返回 false，finalizeTurn 就把 goal 判 blocked，
    // 而不是走 OVERLOAD_RESUME_DELAY_MS 的短窗口续跑 —— 可自愈的容量抖动变成死局。
    expect(
      classifyTurnOverload({
        message: 'The upstream declined this request.',
        codexErrorInfo: 'serverOverloaded',
      }),
    ).toBe(true);
    // 连 message 都没有时同样成立（host 合成的错误可能不带文案）。
    expect(classifyTurnOverload({ codexErrorInfo: 'serverOverloaded' })).toBe(true);
  });

  it('结构化 reason=upstream-overload 命中时不依赖文案，大写展示态 reason 不触发重试判定', () => {
    expect(
      classifyTurnOverload({
        message: 'The upstream declined this request.',
        reason: 'upstream-overload',
      }),
    ).toBe(true);
    // telegram-bot-parity.md: 大写 UPSTREAM_OVERLOADED 仅作展示文案映射，不触发自动重试。
    expect(
      classifyTurnOverload({
        message: 'stream disconnected before completion',
        reason: 'UPSTREAM_OVERLOADED',
      }),
    ).toBe(false);
  });

  it('非过载的结构化 tag 不误判成过载', () => {
    // usageLimitExceeded 要走限额通道等账号周期重置，不能被拽进一分钟短窗口。
    expect(classifyTurnOverload({ message: 'boom', codexErrorInfo: 'usageLimitExceeded' })).toBe(false);
    expect(classifyTurnOverload({ message: 'boom', codexErrorInfo: 'contextWindowExceeded' })).toBe(false);
    expect(
      classifyTurnOverload({ message: 'stream gone', codexErrorInfo: 'responseStreamDisconnected' }),
    ).toBe(false);
  });

  it('529 命中两条判定，靠调用方优先判过载来消歧', () => {
    // controller 必须先问 classifyTurnOverload：走限额分支会因为账号并未被限流而
    // 拿不到 resetAt，目标就停在 usageLimited 等人手动 resume。
    const data = { message: 'Authorization: [REDACTED]', errorStatus: 529 };
    expect(classifyTurnOverload(data)).toBe(true);
    expect(classifyTurnUsageLimit(data)).toBe(true);
  });

  it('过载续跑窗口保持在分钟级', () => {
    // agent 侧已就地退避过，这里只是第二次机会；调大等于让目标长时间假死。
    expect(OVERLOAD_RESUME_DELAY_MS).toBe(60_000);
  });

  it('连续过载上限保持在小数值', () => {
    // 这是唯一不依赖用户配置的止损闸门：生产默认 maxTurns / budgetTokens 都是
    // null，noProgressStreak 又不被过载轮推进，三道预算护栏一道都拦不住。
    // 调大直接等比放大容量故障期的请求量与额度消耗。
    expect(MAX_CONSECUTIVE_OVERLOAD_TURNS).toBe(3);
  });
});

describe('classifyTurnUsageLimit (billing depletion)', () => {
  it('never treats billing depletion as a periodic limit, even with quota wording', () => {
    expect(classifyTurnUsageLimit({ sdkError: 'billing_error', message: 'quota exceeded' })).toBe(false);
    expect(classifyTurnUsageLimit({ errorStatus: 429, message: 'insufficient_quota: quota exceeded' })).toBe(false);
    expect(classifyTurnUsageLimit({ message: 'Credit balance too low; usage limit reached' })).toBe(false);
  });
});

describe('classifyTurnUsageLimit (Codex structured tag)', () => {
  it('matches codexErrorInfo usageLimitExceeded even without limit wording', () => {
    expect(classifyTurnUsageLimit({ codexErrorInfo: 'usageLimitExceeded', message: 'Upgrade to Pro' })).toBe(true);
  });

  // Plugin-engine structured reasons must route to usage-limit vs overload without depending on wording.
  it('matches ACP plugin structured usage-limit and overload reasons', () => {
    expect(classifyTurnUsageLimit({ reason: 'acp-usage-limit', message: 'upstream text' })).toBe(true);
    expect(
      classifyTurnUsageLimit({
        message: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h13m2s.',
      }),
    ).toBe(true);
    expect(classifyTurnOverload({ reason: 'acp-overloaded', message: 'upstream text' })).toBe(true);
    expect(classifyTurnOverload({ reason: 'acp-usage-limit', message: 'upstream text' })).toBe(false);
  });
});

describe('readTurnUsageResetAt', () => {
  it('falls back to the reset time written in the error text', () => {
    const now = Date.parse('2026-01-24T10:00:00.000Z');
    expect(
      readTurnUsageResetAt(
        { message: 'You have hit your ChatGPT usage limit (plus plan). Try again in ~12 min.' },
        now,
      ),
    ).toBe(now + 12 * 60_000);
  });

  it('reads the reset time carried by the error', () => {
    expect(readTurnUsageResetAt({ sdkError: 'rate_limit', usageResetAt: 1_791_202_800_000 })).toBe(1_791_202_800_000);
  });

  it('returns null when absent or malformed', () => {
    expect(readTurnUsageResetAt({ sdkError: 'rate_limit' })).toBeNull();
    expect(readTurnUsageResetAt({ usageResetAt: '1791202800000' })).toBeNull();
    expect(readTurnUsageResetAt({ usageResetAt: 0 })).toBeNull();
    expect(readTurnUsageResetAt(null)).toBeNull();
  });
});

describe('readStructuredUsageResetAt', () => {
  it('only reads the structured field, never the error text', () => {
    expect(readStructuredUsageResetAt({ usageResetAt: 1_791_202_800_000 })).toBe(1_791_202_800_000);
    expect(readStructuredUsageResetAt({ errorStatus: 429, message: 'Try again in ~2 min.' })).toBeNull();
  });
});

// 目标模式入口(goal-host/index.ts 的 getAccountLimit)用它判智谱 GLM Coding Plan
// 的周期额度例外:5 小时 / 每周窗口用尽时,报错原文写明的重置时刻按例外采信。
describe('readGlmCodingPlanCycleResetAt', () => {
  // now 取目标日期之前几天,保证在任何时区下目标时刻都还没到(跨时区稳定)。
  const NOW = Date.parse('2026-11-01T00:00:00.000Z');
  const RESET_AT = new Date(2026, 10, 6, 18, 54, 3).getTime();
  const GLM_ERROR = {
    sdkError: 'rate_limit',
    errorStatus: 429,
    message:
      'API Error: Request rejected (429) · [1308][已达到 5 小时的使用上限。您的限额将在 2026-11-06 18:54:03 重置。]',
  };

  it('采信报错原文里的裸本地时刻(按本机时区)', () => {
    expect(readGlmCodingPlanCycleResetAt(GLM_ERROR, NOW, { isGlmCodingPlan: true })).toBe(RESET_AT);
  });

  it('别的来源不采信', () => {
    // Coding Plan 默认不采信报错原文里的时刻,GLM 是唯一例外。
    expect(readGlmCodingPlanCycleResetAt(GLM_ERROR, NOW, { isGlmCodingPlan: false })).toBeNull();
  });

  it('普通 429 不是周期额度,不排期', () => {
    expect(
      readGlmCodingPlanCycleResetAt(
        { errorStatus: 429, message: 'API Error: Request rejected (429) · Too many requests' },
        NOW,
        { isGlmCodingPlan: true },
      ),
    ).toBeNull();
  });

  it('本机时区不可信时不按本机时区换算', () => {
    // SSH / 远程 Agent 的报错用的是那台机器的本地时间。
    expect(
      readGlmCodingPlanCycleResetAt(GLM_ERROR, NOW, {
        isGlmCodingPlan: true,
        localTimeZoneTrusted: false,
      }),
    ).toBeNull();
  });

  it('带时区的时刻不走这条分支(其余分支仍只对订阅账号生效)', () => {
    expect(
      readGlmCodingPlanCycleResetAt(
        {
          errorStatus: 429,
          message: '已达到 5 小时的使用上限。您的限额将在 2026-11-06T18:54:03Z 重置。',
        },
        NOW,
        { isGlmCodingPlan: true },
      ),
    ).toBeNull();
  });

  it('这条报错文案算账号限额(目标模式落 usageLimited 而不是 blocked)', () => {
    expect(classifyTurnUsageLimit(GLM_ERROR)).toBe(true);
  });
});
