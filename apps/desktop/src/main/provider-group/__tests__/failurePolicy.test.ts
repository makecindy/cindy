/**
 * 供应商组「这次失败怎么办」的唯一判定(provider-groups.md §6.1「怎么判断换不换」)：默认换，只有换到哪台都一样、
 * 或不是那台电脑的问题时不换。下面按「故障 × 阶段」列出验收表，所有路径(新任务启动、运行中、换过去、分享的人
 * 中转)都问这一个判定。
 */
import { SESSION_CLOSED_MID_TURN_MESSAGE } from '@cindy/maker-core';
import { describe, expect, it } from 'vitest';
import { createPiTranslateContext, disposePiTranslateContext, translatePiEvent } from '../../../../../../packages/maker-core/src/agents/pi/translator';
import { createAsyncQueue } from '../../../../../../packages/maker-core/src/agents/shared/async-queue';
import { createConsoleLogger } from '../../../../../../packages/maker-core/src/interfaces/logger';
import type { AgentEvent } from '../../../../../../packages/maker-core/src/types/events';

import {
  decideProviderGroupFailure,
  describeProviderGroupFailure,
  mixedPoolRecoveryDisposition,
  PROVIDER_GROUP_SUPERSEDED_ERROR,
  PROVIDER_GROUP_UNAVAILABLE_ERROR,
  providerGroupFailureSignals,
  providerGroupUnavailableError,
  type ProviderGroupFailurePhase,
} from '../failurePolicy';
import type { InterruptedTurnErrorSignals } from '../../maker-ipc/interruptedTurnAutoResume';

const switchTo = (cause: string, connection: 'lost' | 'check' | null = null) => ({
  action: 'switch',
  cause,
  connection,
  cool: cause === 'usage-limit' || cause === 'auth' || cause === 'overload',
});
const stay = (why: string) => ({ action: 'stay', why });

const PHASES: ProviderGroupFailurePhase[] = ['start', 'run', 'target'];

// #12473 (unit): Pi receives a string, while the group's existing 400 fixture already has a status.
const gatewayBody = JSON.stringify({ message: JSON.stringify({ error: {
  message: "This request carries 102 images in all; model takes at most 100 per request, earlier turns' images included.",
  type: 'invalid_request_error', code: 'bad_request', param: 'messages',
} }) });

it.each([
  [`400: ${gatewayBody}`, stay('invalid-request')],
  ['400: {"message":"Too many images","type":"invalid_request_error"}', stay('invalid-request')],
  [`HTTP 401: ${gatewayBody}`, switchTo('auth')],
  [`HTTP 429: ${gatewayBody}`, switchTo('usage-limit')],
  ['400: upstream connection reset', switchTo('failed')],
  [`Connection reset after 400: ${gatewayBody}`, switchTo('failed')],
] as const)('settles one Pi failure and routes it by cause (%s)', async (errorMessage, expected) => {
  const ctx = createPiTranslateContext(createConsoleLogger());
  const queue = createAsyncQueue<AgentEvent>();
  try {
    translatePiEvent({ type: 'agent_start' }, queue, ctx);
    translatePiEvent({ type: 'message_end', message: {
      role: 'assistant', content: [], stopReason: 'error', errorMessage,
    } }, queue, ctx);
    translatePiEvent({ type: 'agent_end' }, queue, ctx);
    translatePiEvent({ type: 'agent_settled' }, queue, ctx);
    queue.end();
    const decisions = [];
    for await (const event of queue) {
      if (event.type === 'error') {
        expect(event.data).toMatchObject({ isTerminal: true });
        decisions.push(decideProviderGroupFailure(providerGroupFailureSignals(event.data), 'run'));
      }
    }
    expect(decisions).toEqual([expected]);
  } finally {
    disposePiTranslateContext(ctx);
  }
});

describe('decideProviderGroupFailure — the account on that computer', () => {
  it.each<[string, InterruptedTurnErrorSignals, ReturnType<typeof switchTo>]>([
    ['usage limit (Claude tag)', { sdkError: 'rate_limit' }, switchTo('usage-limit')],
    ['usage limit (Codex tag)', { codexErrorInfo: 'usageLimitExceeded' }, switchTo('usage-limit')],
    ['rate limit (Codex 0.156 tag)', { codexErrorInfo: 'rateLimitExceeded' }, switchTo('usage-limit')],
    ['billing depleted', { sdkError: 'billing_error' }, switchTo('usage-limit')],
    ['xAI billing rejection', { errorStatus: 403, message: 'You have run out of credits or need a Grok subscription.' }, switchTo('usage-limit')],
    ['HTTP 429', { errorStatus: 429, message: 'rate limited' }, switchTo('usage-limit')],
    ['signed out (tag)', { sdkError: 'authentication_failed' }, switchTo('auth')],
    ['signed out (401)', { errorStatus: 401 }, switchTo('auth')],
    // #11484 unit: the new explicit account rejection uses the existing account
    // fallback/cooling policy, never generic transport failure or same-source retry.
    ['upstream account denied', { reason: 'account_access_denied', message: 'Access denied' }, switchTo('auth')],
    // 2026-11-27: a Claude account on hold fell through to `failed` (cool: false), so the group kept
    // handing tasks back to that computer. It is an account denial like the row above.
    ['Claude account on hold', {
      sdkError: 'account_on_hold',
      message: "Your account is on hold and can't use Claude Code. View details or appeal: https://claude.ai/restricted",
    }, switchTo('auth')],
    ['signed out (Codex)', { codexErrorInfo: 'unauthorized' }, switchTo('auth')],
    ['invalid API key text', { message: 'Invalid API key provided' }, switchTo('auth')],
    ['agent not authenticated at start', { message: 'Claude Code is not authenticated' }, switchTo('auth')],
    ['overloaded (529)', { errorStatus: 529 }, switchTo('overload')],
    ['overloaded (Codex)', { codexErrorInfo: 'serverOverloaded' }, switchTo('overload')],
  ])('%s → switch and record it in the group (cool)', (_name, signals, expected) => {
    for (const phase of PHASES) expect(decideProviderGroupFailure(signals, phase)).toEqual(expected);
  });
});

/**
 * 任务绑定账号不可用：按宿主给出的稳定码判，不按给用户看的文案。
 * 2026-11-12 实测回归：旧文案「requires login or quota reset」里的 quota 让「读不到账号状态」
 * 被当成用量上限，整台电脑冷却 30 分钟；组里只有本机时无处可换，重启后所有新任务被拒。
 * 改成结构化码后又反过来漏判了真正的额度耗尽与登录失效。冷却口径：provider-groups.md §6.1
 * 「记不记进组的状态」——只有账号的问题记进组，其余只在这一轮不再试。
 * 失效后果：用户可见文案一旦改词就重新决定要不要把整台电脑封半小时。
 * 最小失败输入：LIMITED / LOGIN_REQUIRED 的真实错误串(修前落到 failed、cool:false)。tier：默认 unit。
 */
describe('decideProviderGroupFailure — the task’s bound subscription account', () => {
  it.each<[string, InterruptedTurnErrorSignals, ReturnType<typeof switchTo>]>([
    ['usage window exhausted', {
      message: '[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset',
    }, switchTo('usage-limit')],
    ['usage window exhausted, with its reset time', {
      message: '[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset\nresetAtMs=1900000000000',
    }, switchTo('usage-limit')],
    ['login required', {
      message: '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login',
    }, switchTo('auth')],
    ['host send wrapper', {
      message: 'LAZY_CREATE_FAILED: [SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset',
    }, switchTo('usage-limit')],
    // 一次读取抖动 / 正在登录不是账号故障：换下一台，但不能把整台电脑记进冷却。
    ['account state unreadable', {
      message: '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable',
    }, switchTo('failed')],
    ['unrelated login wording is not the known executor rejection', {
      message: 'Another service requires login',
    }, switchTo('failed')],
    ['account cannot serve this request', {
      message: '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account cannot be used for this request',
    }, switchTo('failed')],
    ['signing in there', {
      message: '[SUBSCRIPTION_ACCOUNT_SIGNING_IN] The task subscription account is signing in',
    }, switchTo('failed')],
    // 并发上限满不是账号故障，也不得因为文案里有 limit 就被当成用量上限。
    ['every account at its concurrency limit', {
      message: '[SUBSCRIPTION_ACCOUNTS_FULL] every available subscription account has reached its concurrency limit',
    }, switchTo('failed')],
  ])('%s', (_name, signals, expected) => {
    for (const phase of PHASES) expect(decideProviderGroupFailure(signals, phase)).toEqual(expected);
  });
});

// The old bridge used the same message for a provider-id mismatch, a missing
// reader and a signed-out account. The log alone must not cool a healthy member.
it.each([
  'The selected OpenAI subscription account requires login',
  'OpenAI/ChatGPT upstream request failed: The selected OpenAI subscription account requires login',
])('keeps an ambiguous old Pi rejection out of auth cooling: %s', message => {
  for (const phase of PHASES)
    expect(decideProviderGroupFailure({ message, sdkError: message }, phase)).toEqual(switchTo('failed'));
});

describe('decideProviderGroupFailure — that computer cannot be reached or cannot take the task', () => {
  it.each<[string, InterruptedTurnErrorSignals, ReturnType<typeof switchTo>]>([
    // 只是连接断了：先等它恢复，现读第一次就连得上算恢复。
    ['device unreachable', { message: '[REMOTE_AGENT_DEVICE_UNREACHABLE] unreachable' }, switchTo('unavailable', 'lost')],
    ['Cindy restarted there (expired)', { message: '[REMOTE_AGENT_EXPIRED] session expired' }, switchTo('unavailable', 'lost')],
    ['Cindy restarted there (not found)', { message: '[REMOTE_AGENT_NOT_FOUND] no such session' }, switchTo('unavailable', 'lost')],
    // 可能连不上：现读一次，确实连不上才等。
    ['reader gave up (2 minutes)', {
      message: '[REMOTE_AGENT_UNAVAILABLE] The computer running this agent is unreachable.',
      reason: 'remote_agent_closed',
    }, switchTo('unavailable', 'check')],
    ['agent there stopped unexpectedly', { reason: 'remote_agent_closed', message: 'stream broke' }, switchTo('unavailable', 'check')],
    ['shared computer unreachable', { message: '[REMOTE_AGENT_SHARE_UNAVAILABLE] not available' }, switchTo('unavailable', 'check')],
    ['too busy', { message: '[REMOTE_AGENT_BUSY] too many tasks' }, switchTo('unavailable', 'check')],
    // 那台本身现在不能接：不等，直接换。
    ['remote invocation turned off', { message: '[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] not allowed' }, switchTo('unavailable')],
    ['model not offered there', { message: '[REMOTE_AGENT_MODEL_UNAVAILABLE] no such model' }, switchTo('unavailable')],
    ['share paused', { message: '[REMOTE_AGENT_SHARE_PAUSED] paused' }, switchTo('unavailable')],
    ['share removed', { message: '[REMOTE_AGENT_SHARE_REMOVED] removed' }, switchTo('unavailable')],
    ['account changed there', { message: '[REMOTE_AGENT_ACCOUNT_CHANGED] changed' }, switchTo('unavailable')],
    ['Cindy too old there', { message: '[REMOTE_AGENT_PEER_TOO_OLD] too old' }, switchTo('unavailable')],
    ['agent not installed there', { message: '[REMOTE_AGENT_UNSUPPORTED] codex is not available on this computer' }, switchTo('unavailable')],
    ['wrapped code in the middle', { message: 'open failed: [REMOTE_AGENT_DEVICE_UNREACHABLE] gone' }, switchTo('unavailable', 'lost')],
  ])('%s → switch (no cooling)', (_name, signals, expected) => {
    for (const phase of PHASES) expect(decideProviderGroupFailure(signals, phase)).toEqual(expected);
  });
});

describe('decideProviderGroupFailure — everything else is that computer’s problem (default: switch)', () => {
  it.each<[string, InterruptedTurnErrorSignals]>([
    ['agent ended mid-turn', {
      message: 'Session event loop stopped unexpectedly without a terminal event',
      reason: 'session_event_loop_crashed',
    }],
    ['agent event loop crashed', { message: 'Session event loop stopped unexpectedly: boom', reason: 'session_event_loop_crashed' }],
    ['no error details', { message: '任务执行失败（模型未返回错误详情）。', reason: 'turn-failed' }],
    ['502 after retries', { message: 'API Error: 502 Bad Gateway', errorStatus: 502 }],
    ['503 after retries', { message: 'Service Unavailable', errorStatus: 503 }],
    ['stream cut after retries', { message: 'API Error: Connection closed mid-response.', sdkError: 'server_error' }],
    ['network timeout after retries', { message: 'Request timed out' }],
    ['stalled turn after retries', { message: 'no events', reason: 'turn_no_event_timeout' }],
    ['Codex reconnect stalled', { message: 'stalled', reason: 'codex_reconnect_stalled' }],
    ['SDK stream crashed', { message: 'crash', reason: 'sdk_stream_crashed' }],
    ['unknown agent start error', { message: 'spawn ENOENT' }],
  ])('%s → switch with cause failed, not recorded in the group', (_name, signals) => {
    for (const phase of PHASES) expect(decideProviderGroupFailure(signals, phase)).toEqual(switchTo('failed'));
  });
});

describe('decideProviderGroupFailure — any computer would fail the same way (stay)', () => {
  it.each<[string, InterruptedTurnErrorSignals, string]>([
    ['prompt too long', { sdkError: 'invalid_request', message: 'prompt is too long' }, 'context'],
    ['context overflow reason', { reason: 'context-overflow', message: 'too long' }, 'context'],
    ['Codex context window', { codexErrorInfo: 'contextWindowExceeded', message: 'x' }, 'context'],
    ['Codex history oversized', { reason: 'codex_history_oversized', message: 'x' }, 'context'],
    ['output limit', { reason: 'output-limit', message: 'x' }, 'context'],
    ['Claude output limit without a reason or message', { sdkError: 'max_output_tokens' }, 'context'],
    ['Claude output limit with opaque terminal wording', { sdkError: 'max_output_tokens', message: 'SDK request failed', reason: 'api_error' }, 'context'],
    ['invalid request', { sdkError: 'invalid_request', message: 'messages: field required' }, 'invalid-request'],
    ['HTTP 400', { errorStatus: 400, message: 'bad request' }, 'invalid-request'],
    ['HTTP 413', { errorStatus: 413, message: 'too large' }, 'invalid-request'],
    ['Codex bad request', { codexErrorInfo: 'badRequest', message: 'x' }, 'invalid-request'],
    ['content policy', { codexErrorInfo: 'cyberPolicy', message: 'x' }, 'policy'],
    // 测试价值：依据供应商安全拦截不换号换电脑绕过（provider-groups.md §6.1 及本次审计要求）；此前缺少 Codex 0.156
    // misalignmentPolicyViolation、provider-safety-refusal reason 及 403 安全拦截文本的覆盖，403/无状态拦截会落入 switchTo('failed') 换号重试；
    // 生产入口 decideProviderGroupFailure；最小失败输入为带 403 的安全拦截信号；tier: unit。
    ['Codex misalignment policy', { codexErrorInfo: 'misalignmentPolicyViolation', errorStatus: 403, message: 'Policy violation' }, 'policy'],
    ['translator safety refusal reason', { reason: 'provider-safety-refusal', errorStatus: 403, message: 'Blocked' }, 'policy'],
    ['Anthropic content filtering policy text', { errorStatus: 403, message: 'Output blocked by content filtering policy' }, 'policy'],
    ['OpenAI safety_violation JSON', { message: '{"error":{"code":"safety_violation","message":"Blocked"}}' }, 'policy'],
    // Unit, provider-groups §6.1: relocating cannot repair the shared proxy's
    // explicit scope refusal. Existing stay inputs did not cover this message.
    ['shared provider scope', { message: 'unexpected status 403 Forbidden: [SHARED_PROVIDER_SCOPE_DENIED] This request is outside the provider shared with you.' }, 'policy'],
    ['shared scope with SDK auth wrapper', { errorStatus: 403, sdkError: 'authentication_failed', message: '[SHARED_PROVIDER_SCOPE_DENIED] This request is outside the provider shared with you.' }, 'policy'],
    ['tool loop', { reason: 'tool_use_loop_detected', message: 'loop' }, 'tool-loop'],
    ['permission denied by user', { message: 'Permission denied by user' }, 'user'],
    ['tool execution failed', { reason: 'turn-failed', message: 'Tool execution failed' }, 'local'],
    ['cancelled before dispatch', { reason: 'cancelled-before-dispatch', message: 'x' }, 'user'],
  ])('%s → stay (%s)', (_name, signals, why) => {
    for (const phase of PHASES) expect(decideProviderGroupFailure(signals, phase)).toEqual(stay(why));
  });

  it('does not count usage limits wrapped as invalid_request as a request problem', () => {
    expect(decideProviderGroupFailure({ sdkError: 'invalid_request', errorStatus: 429, message: 'rate limited' }, 'run'))
      .toEqual(switchTo('usage-limit'));
  });

  it('keeps ambiguous upstream 403s eligible for the existing group recovery', () => {
    for (const phase of PHASES) {
      expect(decideProviderGroupFailure({ errorStatus: 403, message: 'Forbidden' }, phase)).toEqual(switchTo('failed'));
      // Older proxies also used this sentence when their model catalog went
      // empty. Without the new producer marker it is not proof of scope denial.
      expect(decideProviderGroupFailure({ errorStatus: 403, message: 'This request is outside the provider shared with you.' }, phase))
        .toEqual(switchTo('failed'));
      expect(decideProviderGroupFailure({ errorStatus: 403, sdkError: 'authentication_failed' }, phase)).toEqual(switchTo('auth'));
    }
  });
});

describe('decideProviderGroupFailure — not that computer’s problem (stay)', () => {
  it('this computer closed the running session itself (Library sync, setting change, …)', () => {
    expect(decideProviderGroupFailure({ message: SESSION_CLOSED_MID_TURN_MESSAGE, reason: 'session_event_loop_crashed' }, 'run'))
      .toEqual(stay('local'));
  });

  it('the user took over during the switch', () => {
    for (const phase of PHASES) {
      expect(decideProviderGroupFailure({ message: PROVIDER_GROUP_SUPERSEDED_ERROR }, phase)).toEqual(stay('user'));
    }
  });

  it('the whole group is unavailable', () => {
    expect(decideProviderGroupFailure({ message: PROVIDER_GROUP_UNAVAILABLE_ERROR }, 'run')).toEqual(stay('group-unavailable'));
    const error = providerGroupUnavailableError({ usageLimit: { resetAtMs: 5_000_000 } });
    for (const phase of PHASES) {
      expect(decideProviderGroupFailure({ message: error.message }, phase)).toEqual(stay('group-unavailable'));
    }
  });

  it('the task itself cannot be switched right now (start / target only)', () => {
    for (const code of ['SESSION_RUNNING', 'NOT_FOUND', 'PRECONDITION_FAILED', 'UNSUPPORTED_CAPABILITY']) {
      const signals = { message: `[${code}] nope` };
      expect(decideProviderGroupFailure(signals, 'start')).toEqual(stay('task-state'));
      expect(decideProviderGroupFailure(signals, 'target')).toEqual(stay('task-state'));
    }
  });

  it('nothing to decide on', () => {
    expect(decideProviderGroupFailure(undefined, 'run')).toEqual(stay('no-signal'));
    expect(decideProviderGroupFailure({}, 'run')).toEqual(stay('no-signal'));
  });
});

describe('providerGroupFailureSignals', () => {
  it('reads thrown errors and plain records the same way', () => {
    expect(providerGroupFailureSignals(new Error('[REMOTE_AGENT_BUSY] x'))).toEqual({ message: '[REMOTE_AGENT_BUSY] x' });
    expect(providerGroupFailureSignals('boom')).toEqual({ message: 'boom' });
    expect(providerGroupFailureSignals({ sdkError: 'rate_limit' })).toEqual({ sdkError: 'rate_limit' });
    expect(providerGroupFailureSignals(null)).toEqual({});
  });
});

describe('describeProviderGroupFailure', () => {
  it('logs codes and structured fields only, never the error text', () => {
    const signals = { message: '[REMOTE_AGENT_BUSY] secret prompt text', reason: 'remote_agent_closed', errorStatus: 503 };
    const described = describeProviderGroupFailure(signals, decideProviderGroupFailure(signals, 'run'));
    expect(described).toEqual({
      action: 'switch', cause: 'unavailable', connection: 'check', cool: false,
      code: 'REMOTE_AGENT_BUSY', reason: 'remote_agent_closed', errorStatus: 503,
    });
    expect(JSON.stringify(described)).not.toContain('secret');
  });
});

describe('mixedPoolRecoveryDisposition', () => {
  // 测试价值：验证混合 OpenAI 账号池在容量过载（upstream-overload / serverOverloaded / 529）时允许立即换号恢复：
  // 零产出时返回 retry，Orca Worker 有产出时返回 continue（避免重放原任务），普通任务有产出或无证据时返回 null；
  // 依据 subscription-account-pools.md；此前仅放行 401/402/429/billing/usageLimitExceeded；
  // 生产入口 mixedPoolRecoveryDisposition；最小失败输入为 upstream-overload；tier: unit。
  it.each([
    ['upstream-overload', { reason: 'upstream-overload', message: 'Selected model is at capacity.' }],
    ['serverOverloaded', { codexErrorInfo: 'serverOverloaded', message: 'capacity' }],
    ['HTTP 529', { errorStatus: 529, message: 'Overloaded' }],
  ] as const)('allows immediate mixed-pool failover for %s', (_label, signals) => {
    expect(mixedPoolRecoveryDisposition(signals, false, false)).toBe('retry');
    expect(mixedPoolRecoveryDisposition(signals, false, true)).toBe('retry');
    expect(mixedPoolRecoveryDisposition(signals, true, true)).toBe('continue');
    expect(mixedPoolRecoveryDisposition(signals, true, false)).toBeNull();
    expect(mixedPoolRecoveryDisposition(signals, undefined, true)).toBeNull();
  });

  it('keeps non-overload, non-rejection failures out of mixed-pool immediate retry', () => {
    expect(mixedPoolRecoveryDisposition({ errorStatus: 503, message: 'Service Unavailable' }, false, false)).toBeNull();
    expect(mixedPoolRecoveryDisposition({ errorStatus: 400, sdkError: 'invalid_request', message: 'bad' }, false, true)).toBeNull();
  });
});
