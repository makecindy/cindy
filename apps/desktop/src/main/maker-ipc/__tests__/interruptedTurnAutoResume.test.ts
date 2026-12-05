import { describe, expect, it, vi } from 'vitest';
import { classifyCodexError } from '../../../../../../packages/maker-core/src/agents/codex/translator.js';
import { botGroupRuntimeFailureCode } from '../botGroupRuntimeFailure.js';
import { classifyTurnOverload, classifyTurnUsageLimit } from '../../goal-host/usageLimit.js';

import {
  ACP_TRANSIENT_ENTITY_NOT_FOUND_MAX_CONSECUTIVE_ATTEMPTS,
  INTERRUPTED_TURN_EPISODE_WINDOW_MS,
  INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS,
  INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS,
  InterruptedTurnAutoResumeGuard,
  interruptedTurnResumeDelayMs,
  isAcceptedTurnContinuationOnlyReason,
  isAcpTransientEntityNotFoundError,
  isContinuationOnlyAutoResumeReason,
  isAutoResumeUserMessage,
  isInterruptedTurnError,
  isSubstantiveProgressEvent,
  shouldPreserveWaitingContinuationOnlyAutoResume,
  shouldPreserveWaitingRuntimeRebuildAutoResume,
  shouldPreserveRuntimeFallbackAutoResume,
  shouldPreservePreSendAutoResumeRebuild,
} from '../interruptedTurnAutoResume.js';

describe('runtime fallback rebuild ownership', () => {
  it.each(['runtime-refresh', 'requested', 'unexpected', 'agent-switch', 'deleted'])('preserves the exact live retry only for its own rebuild: %s', closeReason => {
    const input = { closeReason, leasedAttemptToken: 1, guardIsCurrentAttempt: true,
      bookIsCurrentAttempt: true, coordinatorAttemptToken: 1, isAutoResumePending: true, hasLiveSchedule: true };
    expect(shouldPreserveRuntimeFallbackAutoResume(input)).toBe(['runtime-refresh', 'requested', 'agent-switch'].includes(closeReason));
    for (const stale of [{ leasedAttemptToken: undefined }, { guardIsCurrentAttempt: false },
      { bookIsCurrentAttempt: false }, { coordinatorAttemptToken: 2 }, { isAutoResumePending: false }, { hasLiveSchedule: false }]) {
      expect(shouldPreserveRuntimeFallbackAutoResume({ ...input, ...stale })).toBe(false);
    }
  });
});

// Basis: pre-send subscription/plugin failover and native-session recovery close
// the old runtime inside both rehydrateCloseSuppression and the auto-resume
// send lease while the retry is already in sendToAgent. Gap: previously either
// pre-send rebuilds tore down autoResumeBookkeeping and failed the active
// scheduler run, or without the send-scope lease an unrelated close could
// inherit preservation. Tier: unit.
describe('pre-send auto-resume rebuild ownership', () => {
  it.each([
    { closeReason: 'runtime-refresh', expected: true },
    { closeReason: 'requested', expected: true },
    { closeReason: 'agent-switch', expected: true },
    { closeReason: 'unexpected', expected: true },
    { closeReason: 'deleted', expected: false },
    { closeReason: 'account-boundary', expected: false },
    { closeReason: 'app-quit', expected: false },
  ])('returns $expected for closeReason=$closeReason only when all fences hold', ({ closeReason, expected }) => {
    const allFences = {
      closeReason,
      isRehydrateCloseSuppressed: true,
      isPreSendAutoResumeRebuild: true,
      hasInFlightPreSendAutoResume: true,
    };
    expect(shouldPreservePreSendAutoResumeRebuild(allFences)).toBe(expected);
    for (const missing of [
      { isRehydrateCloseSuppressed: false },
      { isPreSendAutoResumeRebuild: false },
      { hasInFlightPreSendAutoResume: false },
    ]) {
      expect(shouldPreservePreSendAutoResumeRebuild({ ...allFences, ...missing })).toBe(false);
    }
  });
});

// 判定单测的核心是**白名单收紧**:自动重试一个确定性失败(认证过期、协议错)会反复
// 烧额度并反复报错,所以只有识别得了的"上游把 turn 打断了"才允许自愈。
describe('isInterruptedTurnError', () => {
  // #8309 / unit: the real translator feeds ordinary host and goal classifiers.
  // Existing tests inject reason/status directly and miss nested diagnostics.
  it('keeps nested 529 exhaustion out of host and goal recovery', () => {
    const data = classifyCodexError({ message: 'stream disconnected before completion',
      codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 529 } } }).data;
    expect(data.reason).toBe('UPSTREAM_OVERLOADED');
    expect(isInterruptedTurnError(data)).toBe(false);
    // A terminal snapshot consumer can omit codexErrorInfo; reason must suffice.
    expect(isInterruptedTurnError({ message: data.message, reason: typeof data.reason === 'string' ? data.reason : undefined })).toBe(false);
    expect(botGroupRuntimeFailureCode(data)).toBe('UPSTREAM_OVERLOADED');
    expect(classifyTurnOverload(data)).toBe(false);
    expect(classifyTurnUsageLimit(data)).toBe(false);
  });

  it.each([
    'stream disconnected before completion: stream closed before response.completed',
    'The request failed during streaming.',
  ])('keeps Codex stream-interrupt "%s" presentation-only and out of host auto-resume', message => {
    const data = classifyCodexError({
      message,
      codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } as never,
    }).data;
    expect(data.reason).toBe('upstream-stream-interrupted');
    expect(isInterruptedTurnError(data)).toBe(false);
    expect(classifyTurnOverload(data)).toBe(false);
    expect(classifyTurnUsageLimit(data)).toBe(false);
  });

  // #11484 unit: a definitive account denial must not replay the same input even
  // if the preserved upstream explanation also contains transport vocabulary.
  it('does not retry an explicitly denied upstream account', () => {
    expect(isInterruptedTurnError({ reason: 'account_access_denied', message: 'connection failed',
      codexErrorInfo: 'httpConnectionFailed' })).toBe(false);
  });
  const availabilityError = "Error Code null: Service temporarily unavailable. The model's availability is currently degraded.";

  it('recovers code-less service availability errors and opaque HTTP 503 errors', () => {
    expect(isInterruptedTurnError({ message: availabilityError })).toBe(true);
    expect(isInterruptedTurnError({ message: 'opaque', errorStatus: 503 })).toBe(true);
  });

  it.each([400, 401, 402, 403, 404, 413, 429])(
    'does not override explicit HTTP %s with availability wording', (errorStatus) => {
      expect(isInterruptedTurnError({ message: availabilityError, errorStatus })).toBe(false);
    },
  );

  it.each(
    ['authentication_failed', 'authentication_error', 'billing_error', 'rate_limit', 'invalid_request', 'permission_error', 'insufficient_quota', 'context_length_exceeded']
      .flatMap(sdkError => [undefined, 502, 503, 504, 529].map(errorStatus => ({ sdkError, errorStatus }))),
  )(
    'does not override $sdkError with availability wording or HTTP $errorStatus', ({ sdkError, errorStatus }) => {
      expect(isInterruptedTurnError({ message: availabilityError, sdkError, errorStatus })).toBe(false);
    },
  );

  it('leaves account usage limits to the reset-time wait instead of a quick reconnect', () => {
    expect(isInterruptedTurnError({ message: availabilityError, errorStatus: 503, usageLimit: true })).toBe(false);
    expect(
      isInterruptedTurnError({ message: availabilityError, codexErrorInfo: 'usageLimitExceeded' }),
    ).toBe(false);
  });

  it.each([502, 503, 504, 529])('still recovers HTTP %s without a rejection category', (errorStatus) => {
    expect(isInterruptedTurnError({ message: 'opaque', sdkError: 'server_error', errorStatus })).toBe(true);
  });

  it('preserves text compatibility for unclassified server errors', () => {
    expect(isInterruptedTurnError({ message: availabilityError, errorStatus: 500 })).toBe(true);
    expect(isInterruptedTurnError({ message: 'Selected model is at capacity.', errorStatus: 500 })).toBe(true);
    expect(isInterruptedTurnError({ message: 'opaque', errorStatus: 500 })).toBe(false);
  });

  it('does not layer host retries over exhausted Pi retries', () => {
    expect(isInterruptedTurnError({ message: availabilityError, reason: 'pi-gateway-drop' })).toBe(false);
  });

  it('never automatically resumes a detected tool loop, even with network-like text', () => {
    expect(isInterruptedTurnError({
      reason: 'tool_use_loop_detected', message: 'Request timed out',
      toolLoop: { kind: 'rotation', count: 128 },
    })).toBe(false);
    expect(isAcceptedTurnContinuationOnlyReason('tool_use_loop_detected')).toBe(false);
  });
  it.each(['bridge_upstream_response_idle_timeout', 'bridge_turn_no_event_timeout'])(
    'does not continue a bridge timeout before the user input has executed: %s', (reason) => {
    expect(isInterruptedTurnError({ reason, message: 'request timed out' })).toBe(false);
    expect(isAcceptedTurnContinuationOnlyReason(reason)).toBe(false);
  });
  // 2026-07-30 实测的真实形态(Claude Code SDK 2.1.219 + Bedrock):SSE 流被中途切断,
  // terminal_reason='api_error'、sdkError='server_error'、无 HTTP 状态码。这条用例是
  // 回归锚 —— 上游改文案时它会先红。
  it('matches the real observed stream-truncation error', () => {
    expect(
      isInterruptedTurnError({
        sdkError: 'server_error',
        message: 'API Error: Connection closed mid-response. The response above may be incomplete.',
      }),
    ).toBe(true);
  });

  // 同一物理故障的第二种上游措辞(2026-07-30 实测,Cindy 真实会话日志:
  // terminalReason='api_error'、sdkError='server_error'、durationMs≈100s 即已有产出)。
  // 上一条锚的是 "Connection closed",这条锚的是 "Server error" —— 两条一起证明判定不能
  // 只挂在单一措辞上(这些字符串是 CLI 内部文案,不是协议字段)。
  it('matches the second observed wording of the same truncation', () => {
    expect(
      isInterruptedTurnError({
        sdkError: 'server_error',
        message: 'API Error: Server error mid-response. The response above may be incomplete.',
      }),
    ).toBe(true);
  });

  // Codex 的容量错误**一律**带 reason='upstream-overload'(translator 对每条都盖,
  // renderer 隔着 IPC 只能靠它本地化)。reason 门若不给它开例外,「容量 + 已有产出」
  // 这一格对 Codex 就是死代码 —— 而那一格正是本份要接的(codex review P1)。
  it('accepts the classified retryable overload reason (Codex 容量 + 已有产出)', () => {
    expect(
      isInterruptedTurnError({
        reason: 'upstream-overload',
        message: 'Selected model is at capacity. Please try a different model.',
      }),
    ).toBe(true);
    // 结构化 reason 比文案可靠:codex 改了容量措辞也照样接管。
    expect(
      isInterruptedTurnError({
        reason: 'upstream-overload',
        message: 'The upstream declined this request.',
      }),
    ).toBe(true);
  });

  it('accepts the classified Codex reconnect-stalled reason', () => {
    expect(
      isInterruptedTurnError({
        reason: 'codex_reconnect_stalled',
        message: 'Codex app-server stopped making progress while reconnecting.',
      }),
    ).toBe(true);
  });

  it('accepts stall / idle timeouts so heartbeat-only zombie running can auto-retry', () => {
    // 用量心跳不再刷新看门狗之后，这两类 reason 就是「以为还在跑、其实没进展」。
    // 必须走自动续跑，不能直接把 Continue 交还用户；额度耗尽才停。
    expect(
      isInterruptedTurnError({
        reason: 'turn_no_event_timeout',
        message: 'This turn produced no activity at all for 45 minutes.',
      }),
    ).toBe(true);
    expect(
      isInterruptedTurnError({
        reason: 'upstream_response_idle_timeout',
        message: 'The model stopped responding for a long time.',
      }),
    ).toBe(true);
    expect(isInterruptedTurnError({ reason: 'turn_no_event_timeout' })).toBe(true);
    expect(isInterruptedTurnError({ reason: 'upstream_response_idle_timeout' })).toBe(true);
  });

  // 生产入口与可观察结果：isAcceptedTurnContinuationOnlyReason / isContinuationOnlyAutoResumeReason / isInterruptedTurnError
  // 将 acp-agent-exited 纳入已接受回合的 CONTINUE-only 自动续跑，跨过 250ms terminal-error drain 的 unexpected close。
  // Bug／规则依据：2026-12-02 实机故障（插件热更新重启引擎进程导致活跃 ACP 任务收 acp-agent-exited 后无法自动续跑）。
  // 现有覆盖缺口：此前仅覆盖 timeout / codex_reconnect_stalled，未覆盖 acp-agent-exited。
  // 最小失败输入与 tier：unit，{ reason: 'acp-agent-exited', message: 'The agent process ended unexpectedly.' }。
  it('marks accepted-turn timeouts and ACP agent exits as continuation-only', () => {
    expect(isAcceptedTurnContinuationOnlyReason('turn_no_event_timeout')).toBe(true);
    expect(isAcceptedTurnContinuationOnlyReason('upstream_response_idle_timeout')).toBe(true);
    expect(isAcceptedTurnContinuationOnlyReason('codex_reconnect_stalled')).toBe(true);
    expect(isAcceptedTurnContinuationOnlyReason('acp-agent-exited')).toBe(true);
    expect(isContinuationOnlyAutoResumeReason('acp-agent-exited')).toBe(true);
    expect(isInterruptedTurnError({
      reason: 'acp-agent-exited',
      message: 'The agent process ended unexpectedly.',
    })).toBe(true);
    expect(isAcceptedTurnContinuationOnlyReason('empty-response')).toBe(false);
    expect(isAcceptedTurnContinuationOnlyReason('upstream-overload')).toBe(false);
    expect(isAcceptedTurnContinuationOnlyReason('turn-failed')).toBe(false);
    expect(isAcceptedTurnContinuationOnlyReason(undefined)).toBe(false);
  });

  it('continues a lost remote agent without letting ordinary tasks resume it', () => {
    for (const reason of ['remote_agent_closed', 'remote_agent_lost']) {
      expect(isContinuationOnlyAutoResumeReason(reason)).toBe(true);
      expect(isAcceptedTurnContinuationOnlyReason(reason)).toBe(false);
      expect(isInterruptedTurnError({ reason, message: 'The computer running this agent is unreachable.' })).toBe(false);
    }
    expect(isContinuationOnlyAutoResumeReason('remote_agent_restarted')).toBe(false);
  });

  it('preserves waiting continuation-only auto-resume only across unexpected close', () => {
    const waiting = {
      closeReason: 'unexpected' as const,
      leasedAttemptToken: 7,
      guardIsCurrentAttempt: true,
      bookIsCurrentAttempt: true,
      coordinatorAttemptToken: 7,
      hasLiveSchedule: true,
      hasQueuedAutoResume: false,
      isContinuationOnly: true,
    };
    // Session stall drain / Codex idle ACK-fail close / Claude interrupt-reject drain
    // 都是 vendor 自己 close，Maker 没有显式 reason → unexpected。
    expect(shouldPreserveWaitingContinuationOnlyAutoResume(waiting)).toBe(true);
    expect(
      shouldPreserveWaitingContinuationOnlyAutoResume({ ...waiting, closeReason: 'requested' }),
    ).toBe(false);
    expect(
      shouldPreserveWaitingContinuationOnlyAutoResume({ ...waiting, closeReason: 'agent-switch' }),
    ).toBe(false);
    expect(
      shouldPreserveWaitingContinuationOnlyAutoResume({
        ...waiting,
        leasedAttemptToken: undefined,
      }),
    ).toBe(true);
    expect(
      shouldPreserveWaitingContinuationOnlyAutoResume({
        ...waiting,
        leasedAttemptToken: undefined,
        coordinatorAttemptToken: null,
        hasLiveSchedule: false,
        hasQueuedAutoResume: true,
      }),
    ).toBe(false);
    expect(
      shouldPreserveWaitingContinuationOnlyAutoResume({ ...waiting, hasLiveSchedule: false }),
    ).toBe(false);
    expect(
      shouldPreserveWaitingContinuationOnlyAutoResume({
        ...waiting,
        hasLiveSchedule: false,
        hasQueuedAutoResume: true,
      }),
    ).toBe(true);
    expect(
      shouldPreserveWaitingContinuationOnlyAutoResume({
        ...waiting,
        hasLiveSchedule: false,
        hasQueuedAutoResume: true,
        closeReason: 'requested',
      }),
    ).toBe(false);
    expect(
      shouldPreserveWaitingContinuationOnlyAutoResume({
        ...waiting,
        coordinatorAttemptToken: 8,
      }),
    ).toBe(false);
    expect(
      shouldPreserveWaitingContinuationOnlyAutoResume({
        ...waiting,
        guardIsCurrentAttempt: false,
      }),
    ).toBe(false);
    expect(
      shouldPreserveWaitingContinuationOnlyAutoResume({
        ...waiting,
        isContinuationOnly: false,
      }),
    ).toBe(false);
    // 2026-12-04 incident: terminal error drain (250ms) calls closeFromRuntime()
    // (closeReason='unexpected', wasClosedByRuntime=true) on non-continuation-only
    // errors such as `acp-request-failed`. Keep the already-approved retry alive
    // across runtime self-close, while still rejecting explicit or non-runtime closes.
    expect(
      shouldPreserveWaitingContinuationOnlyAutoResume({
        ...waiting,
        leasedAttemptToken: undefined,
        isContinuationOnly: false,
        wasClosedByRuntime: true,
      }),
    ).toBe(true);
    expect(
      shouldPreserveWaitingContinuationOnlyAutoResume({
        ...waiting,
        leasedAttemptToken: undefined,
        isContinuationOnly: false,
        wasClosedByRuntime: true,
        closeReason: 'requested',
      }),
    ).toBe(false);
    expect(
      shouldPreserveWaitingContinuationOnlyAutoResume({
        ...waiting,
        leasedAttemptToken: undefined,
        isContinuationOnly: false,
        wasClosedByRuntime: false,
      }),
    ).toBe(false);
  });

  it('rejects oversized-history classification so auto-resume cannot loop', () => {
    expect(
      isInterruptedTurnError({
        reason: 'codex_history_oversized',
        message: 'Codex remote compaction cannot finish because this thread\'s live history is oversized.',
      }),
    ).toBe(false);
  });

  it('accepts the classified empty-response reason (#2320)', () => {
    // translator 只在「发起过 API 调用、零文本、零工具、零 usage 增量」的严格
    // 形态下盖这个 key —— 上游/网关返回退化空响应,与流被切断同属连接层故障,
    // 由既有连续失败上限与人工介入周期硬上限止损。
    expect(
      isInterruptedTurnError({
        reason: 'empty-response',
        message: 'The model returned an empty response.',
      }),
    ).toBe(true);
    // reason 是权威判据:不要求 sdkError tag,也不要求文案形态。
    expect(isInterruptedTurnError({ reason: 'empty-response' })).toBe(true);
  });

  it('accepts the classified malformed-tool-markup reason (#2518)', () => {
    // translator 只在「零结构化 tool_use、正文命中泄漏工具调用标记对」的严格
    // 形态下盖这个 key —— 模型把写坏的工具调用块当纯文本输出,工具没执行;
    // 泄漏正文已落库,恢复走「已有进展 → 续跑提示」分支,模型基于上下文重发
    // 调用即可救回。止损与其他放行 reason 共用同一套上限与退避。
    expect(
      isInterruptedTurnError({
        reason: 'malformed-tool-markup',
        message: '模型输出了格式错误的工具调用块。',
      }),
    ).toBe(true);
    expect(isInterruptedTurnError({ reason: 'malformed-tool-markup' })).toBe(true);
  });

  it('rejects errors that carry a stable reason (已分类,另有处置路径)', () => {
    for (const reason of ['turn-failed', 'silent-stop-exhausted', 'output-limit']) {
      expect(
        isInterruptedTurnError({
          sdkError: 'server_error',
          reason,
          message: 'Connection closed mid-response.',
        }),
        `reason=${reason} 必须交回用户`,
      ).toBe(false);
    }
  });

  it('带状态码时不再算"流被切断"(上游应答过);状态码本身不属于任何一类就不接管', () => {
    // 400 既不是过载(529 / at capacity)也不是网络类,截断文案在这里不再成立 ——
    // 上游应答过说明流没断,是请求本身被拒。
    expect(
      isInterruptedTurnError({
        sdkError: 'server_error',
        errorStatus: 400,
        message: 'Connection closed mid-response.',
      }),
    ).toBe(false);
  });

  it('rejects non-server_error SDK tags (认证/限额/计费/请求错都是确定性失败)', () => {
    for (const sdkError of [
      'authentication_failed',
      'rate_limit',
      'billing_error',
      'invalid_request',
      'max_output_tokens',
      undefined,
    ]) {
      expect(
        isInterruptedTurnError({
          ...(sdkError ? { sdkError } : {}),
          message: 'Connection closed mid-response.',
        }),
        `sdkError=${String(sdkError)} 不该自动续跑`,
      ).toBe(false);
    }
  });

  it('rejects server_error whose message is not a recognizable shape', () => {
    for (const message of ['', 'Internal server error', 'Unauthorized file system access']) {
      expect(isInterruptedTurnError({ sdkError: 'server_error', message })).toBe(false);
    }
    expect(isInterruptedTurnError({ sdkError: 'server_error' })).toBe(false);
  });

  // 第二类:网络到不了上游。同样是"连不上"而不是"请求有问题",且实际使用中最常见。
  // 这一类刻意不要求 server_error tag、也允许带状态码(502/503/504 本身就有)。
  it('accepts network-ish failures regardless of sdk tag or status', () => {
    for (const message of [
      'fetch failed',
      'connect ECONNREFUSED 127.0.0.1:9',
      'socket hang up',
      'Request timed out',
      'API Error: The operation timed out.',
      'The operation timed out.',
      'OpenAI Responses stream ended before a terminal response event',
      'Connection error',
      'upstream unreachable',
      '502 Bad Gateway',
      'Service Unavailable',
      'API Error: upstream stream error: terminated',
      'upstream stream error: socket reset',
    ]) {
      expect(isInterruptedTurnError({ message }), `${message} 应自动重连`).toBe(true);
    }
    expect(isInterruptedTurnError({ message: '503 Service Unavailable', errorStatus: 503 })).toBe(
      true,
    );
  });

  it('does not auto-resume when the inference gateway has no available OAuth accounts', () => {
    const exact =
      'API Error: 503 {"error":"No available OAuth accounts in pool","detail":"No available OAuth accounts: 12 cooling down."}';
    expect(isInterruptedTurnError({ message: exact, errorStatus: 503 })).toBe(false);
    expect(
      isInterruptedTurnError({
        message: '503 Service Unavailable: No available OAuth accounts: 12 cooling down.',
      }),
    ).toBe(false);
    // A stable reason must not override this non-retryable provider signal.
    expect(
      isInterruptedTurnError({
        reason: 'upstream-overload',
        message: 'No available OAuth accounts in pool',
        errorStatus: 503,
      }),
    ).toBe(false);
  });

  it('does not broaden the OAuth-pool exception to a different HTTP status', () => {
    expect(
      isInterruptedTurnError({
        message: 'No available OAuth accounts in pool',
        errorStatus: 400,
      }),
    ).toBe(false);
    // The overload reason normally bypasses message checks. Keeping it retryable
    // for a non-503 status proves the OAuth exception is scoped to HTTP 503.
    expect(
      isInterruptedTurnError({
        reason: 'upstream-overload',
        message: 'No available OAuth accounts in pool',
        errorStatus: 400,
      }),
    ).toBe(true);
    expect(
      isInterruptedTurnError({
        message: 'No available OAuth accounts in pool',
      }),
    ).toBe(false);
  });

  // 第三类:上游没容量。与 #844 的分工靠「本 turn 有没有产出」划清(见判定函数注释),
  // 零产出的容量拒绝由 Codex 侧重投,本份只在已有产出时接手,两者互斥。
  it('accepts capacity / overload failures', () => {
    expect(
      isInterruptedTurnError({ message: 'Selected model is at capacity. Please try a different model.' }),
      'Codex 容量拒绝',
    ).toBe(true);
    expect(isInterruptedTurnError({ message: 'overloaded_error', errorStatus: 529 })).toBe(true);
    expect(isInterruptedTurnError({ message: 'upstream busy', errorStatus: 529 })).toBe(true);
  });

  // 确定性失败必须留在门外:重试它们只会反复烧额度并反复报同一个错。
  it('still rejects deterministic failures after widening', () => {
    for (const [label, signals] of [
      ['401 认证', { message: '401 Missing bearer token' }],
      ['认证 tag', { sdkError: 'authentication_failed', message: 'invalid api key' }],
      ['限额', { sdkError: 'rate_limit', message: 'rate limit exceeded', errorStatus: 429 }],
      ['计费', { sdkError: 'billing_error', message: 'credit balance too low' }],
      ['请求非法', { sdkError: 'invalid_request', message: 'prompt too long' }],
      ['codex thread', { message: 'thread not found' }],
      ['加密内容失效', { message: 'invalid encrypted content' }],
      ['Pi certificate verification failed', { reason: 'tls-certificate-error', message: 'Connection error.: unable to get local issuer certificate (UNABLE_TO_GET_ISSUER_CERT_LOCALLY)' }],
      ['Pi auto-retry 耗尽后交给用户点重试', { reason: 'pi-gateway-drop', message: 'The operation timed out.' }],
      ['Codex 鉴权会话结束', { message: 'app_session_terminated' }],
    ] as Array<[string, Parameters<typeof isInterruptedTurnError>[0]]>) {
      expect(isInterruptedTurnError(signals), `${label} 不该自动重连`).toBe(false);
    }
  });
});

// 这个判据决定「要不要给自动续跑守卫充值额度」。判错的后果不对称:把自动补发误判成
// 人类动作 = 自我充值 = 防死循环的硬保证失效。
describe('isAutoResumeUserMessage', () => {
  it('only trusts the agentMeta.autoResume flag', () => {
    expect(isAutoResumeUserMessage({ autoResume: true })).toBe(true);
    expect(isAutoResumeUserMessage({ autoResume: true, delivery: 'turn' })).toBe(true);
    expect(isAutoResumeUserMessage({ autoResume: false })).toBe(false);
    expect(isAutoResumeUserMessage({ delivery: 'turn' })).toBe(false);
    expect(isAutoResumeUserMessage({})).toBe(false);
    expect(isAutoResumeUserMessage(undefined)).toBe(false);
    expect(isAutoResumeUserMessage(null)).toBe(false);
  });

  it('does not accept truthy-but-not-true values (避免 "true" / 1 这类脏数据放行)', () => {
    expect(isAutoResumeUserMessage({ autoResume: 'true' })).toBe(false);
    expect(isAutoResumeUserMessage({ autoResume: 1 })).toBe(false);
  });

  it('never infers from the message body (人可以手发一条一模一样的续跑文本)', () => {
    // 正文不参与判定 —— 只要没有标记就是人类动作,照常充值。
    expect(
      isAutoResumeUserMessage({ content: '[UI_ACTION_TRIGGER] continue the task' }),
    ).toBe(false);
  });
});

// 「有产出」是连续失败计数归零、上一次重连判成成功的唯一证据。空文本必须排除:
// 否则一个什么都没产出的重连会绕过上限,并在历史里错误显示「已重新连接」(P1 ×2)。
describe('isSubstantiveProgressEvent', () => {
  it('counts tool_use and non-empty text only', () => {
    expect(isSubstantiveProgressEvent({ type: 'tool_use', data: {} })).toBe(true);
    expect(isSubstantiveProgressEvent({ type: 'text', data: { text: 'x' } })).toBe(true);
  });

  it('rejects empty text (translator 在若干路径上会推 text: "")', () => {
    expect(isSubstantiveProgressEvent({ type: 'text', data: { text: '' } })).toBe(false);
    expect(isSubstantiveProgressEvent({ type: 'text', data: {} })).toBe(false);
    expect(isSubstantiveProgressEvent({ type: 'text', data: null })).toBe(false);
    expect(isSubstantiveProgressEvent({ type: 'text', data: { text: 123 } })).toBe(false);
  });

  // 两侧 translator 转发的 text block / delta 内容是任意的,纯空白同样会原样透出。算成产出
  // 的话:空白 delta 可以让连续失败计数永远停在 1/5(绕过上限),历史里还会显示成
  // 「已重新连接」—— 而用户一个字都没看到(codex P1)。
  it('rejects whitespace-only text (用户什么都没看到,不能算产出)', () => {
    for (const text of [' ', '\n', '\n\n', '\t', '  \r\n  ']) {
      expect(
        isSubstantiveProgressEvent({ type: 'text', data: { text } }),
        `text=${JSON.stringify(text)} 不该算产出`,
      ).toBe(false);
    }
    // 夹着空白的真实产出仍然算:实义字符是唯一判据。
    expect(isSubstantiveProgressEvent({ type: 'text', data: { text: '\n好的' } })).toBe(true);
  });

  // 零宽字符是 trim() 的盲区(它只认 \s):只有零宽字符的 text 会被 trim 误判成有内容,
  // 于是自动重连绕过 5 次上限、历史里还显示「已重新连接」(greptile P2)。判据已收敛到
  // shared/visibleText.ts,这条锁的是 main 侧真的接上了它。
  it('rejects zero-width-only text (trim 的盲区)', () => {
    for (const text of ['\u200B', '\uFEFF', '\u200B\u200B\n \u200D', '\u00AD']) {
      expect(
        isSubstantiveProgressEvent({ type: 'text', data: { text } }),
        `text=${JSON.stringify(text)} 用户看不见,不该算产出`,
      ).toBe(false);
    }
    expect(isSubstantiveProgressEvent({ type: 'text', data: { text: '\u200B好' } })).toBe(true);
  });

  it('rejects thinking / status / done and other event types', () => {
    for (const type of ['thinking', 'status', 'done', 'error', 'tool_result', undefined]) {
      expect(
        isSubstantiveProgressEvent({ ...(type ? { type } : {}), data: { text: 'x' } }),
        `${String(type)} 不算产出`,
      ).toBe(false);
    }
  });
});

describe('interruptedTurnResumeDelayMs', () => {
  it('applies exponential backoff with jitter, capped after jitter', () => {
    // random=0.5 → jitter 系数 1.0,拿到裸的指数序列。
    expect(interruptedTurnResumeDelayMs(1, () => 0.5)).toBe(3_000);
    expect(interruptedTurnResumeDelayMs(2, () => 0.5)).toBe(6_000);
    expect(interruptedTurnResumeDelayMs(3, () => 0.5)).toBe(12_000);
    // 第 4、5 次触顶:连续 5 次总等待 ≈ 3+6+12+20+20 = 61s。
    expect(interruptedTurnResumeDelayMs(4, () => 0.5)).toBe(20_000);
    expect(interruptedTurnResumeDelayMs(5, () => 0.5)).toBe(20_000);
    // 触顶后即使 jitter 往上拉也不越过上限(与 overloadRetryDelayMs 同款约束)。
    expect(interruptedTurnResumeDelayMs(9, () => 0.999)).toBe(20_000);
    // jitter 下界:系数 0.75。
    expect(interruptedTurnResumeDelayMs(1, () => 0)).toBe(2_250);
  });
});

function createGuard(opts?: { enabled?: boolean }) {
  let nowMs = 1_000_000;
  const guard = new InterruptedTurnAutoResumeGuard({
    isEnabled: () => opts?.enabled ?? true,
    log: { debug: vi.fn(), warn: vi.fn() },
    now: () => nowMs,
    random: () => 0.5,
  });
  const tick = (ms: number) => {
    nowMs += ms;
  };
  return { guard, tick, now: () => nowMs };
}

const SID = 'session-1';

/** 一个完整的「turn 开始 → 被打断」周期，返回 error 观察时刻。 */
function runInterruptedTurn(g: ReturnType<typeof createGuard>): number {
  g.guard.noteTurnStarted(SID);
  g.tick(30_000);
  return g.now();
}

// 额度模型的核心不变量:连续 N 次零产出会停；即使每次都有一点产出，同一次真人介入
// 之后也受 episode 硬上限保护，绝不无限自动循环。
describe('InterruptedTurnAutoResumeGuard', () => {
  it('shares the same consecutive and episode budget with external recovery paths', () => {
    const g = createGuard();
    for (let i = 1; i <= INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS; i += 1) {
      expect(g.guard.claimExternalAutomaticRecovery(SID)).toMatchObject({
        action: 'allow', attempt: i,
        maxAttempts: INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS,
      });
    }
    expect(g.guard.claimExternalAutomaticRecovery(SID)).toEqual({
      action: 'exhausted', reason: 'consecutive',
      consecutiveAttempts: INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS,
      episodeAttempts: INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS,
    });
    expect(g.guard.isBudgetExhausted(SID)).toBe(true);
    g.guard.noteUserSend(SID);
    expect(g.guard.isBudgetExhausted(SID)).toBe(false);
    expect(g.guard.claimExternalAutomaticRecovery(SID)).toMatchObject({ action: 'allow', attempt: 1 });
  });

  it('returns a declined provider-group reservation before normal auto-resume claims it', () => {
    const g = createGuard();
    expect(g.guard.claimExternalAutomaticRecovery(SID)).toMatchObject({ action: 'allow', attempt: 1 });
    expect(g.guard.releaseExternalAutomaticRecovery(SID)).toBe(true);
    expect(g.guard.onInterruptedTurn(SID, runInterruptedTurn(g))).toMatchObject({ action: 'resume', attempt: 1 });
    expect(g.guard.commitExternalAutomaticRecovery(SID)).toBe(false);
  });

  it('grants up to MAX consecutive attempts, then stops and waits for the user', () => {
    const g = createGuard();
    for (let i = 1; i <= INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS; i++) {
      const decision = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
      expect(decision.action, `第 ${i} 次应放行`).toBe('resume');
      if (decision.action === 'resume') {
        expect(decision.attempt).toBe(i);
        expect(decision.maxAttempts).toBe(INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS);
        expect(decision.sessionTotal).toBe(i);
      }
    }
    expect(g.guard.onInterruptedTurn(SID, runInterruptedTurn(g))).toEqual({
      action: 'exhausted',
      reason: 'consecutive',
      consecutiveAttempts: INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS,
      episodeAttempts: INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS,
    });
  });

  it('does not recharge exhausted retry budget from a late background tool event', () => {
    const g = createGuard();
    for (let i = 0; i < INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS; i += 1) {
      const decision = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
      expect(decision.action).toBe('resume');
      if (decision.action !== 'resume') return;
      g.guard.noteAttemptEvent(SID, decision.attemptToken);
      g.guard.noteAttemptSettled(SID, decision.attemptToken);
    }
    expect(g.guard.onInterruptedTurn(SID, g.now()).action).toBe('exhausted');

    // This models the state-machine side of the listener guard; the source
    // contract test separately locks that register.ts uses the same condition.
    const lateBackgroundToolUse = { type: 'tool_use', turnScope: 'background' };
    if (
      lateBackgroundToolUse.turnScope !== 'background' &&
      isSubstantiveProgressEvent(lateBackgroundToolUse)
    ) {
      g.guard.noteProgress(SID);
    }

    expect(g.guard.onInterruptedTurn(SID, g.now() + 1)).toEqual({
      action: 'exhausted',
      reason: 'consecutive',
      consecutiveAttempts: INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS,
      episodeAttempts: INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS,
    });
  });

  it('model output resets the consecutive counter (但会话累计只增)', () => {
    const g = createGuard();
    let lastAttemptToken = 0;
    // 先耗光连续额度。
    for (let i = 0; i < INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS; i++) {
      const granted = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
      expect(granted.action).toBe('resume');
      if (granted.action === 'resume') lastAttemptToken = granted.attemptToken;
    }
    expect(g.guard.onInterruptedTurn(SID, runInterruptedTurn(g)).action).toBe('exhausted');

    // 连上了、模型有输出 → 归零,又能再来一整轮。
    expect(g.guard.noteProgress(SID, lastAttemptToken)).toBe(true);
    const decision = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
    expect(decision.action).toBe('resume');
    if (decision.action === 'resume') {
      expect(decision.attempt, '本轮计数已归零').toBe(1);
      // 会话累计不重置 —— 它是"这个任务到底重连过多少次"的展示值。
      expect(decision.sessionTotal).toBe(INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS + 1);
    }
  });

  it('即使每次都有进展,同一人工介入周期仍受硬总上限保护', () => {
    const g = createGuard();
    for (let round = 0; round < INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS; round++) {
      const decision = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
      expect(decision.action).toBe('resume');
      if (decision.action === 'resume') {
        expect(decision.episodeAttempt).toBe(round + 1);
        expect(decision.sessionTotal).toBe(round + 1);
        expect(g.guard.noteProgress(SID, decision.attemptToken)).toBe(true);
      }
    }
    expect(g.guard.onInterruptedTurn(SID, runInterruptedTurn(g))).toEqual({
      action: 'exhausted',
      reason: 'episode',
      consecutiveAttempts: 0,
      episodeAttempts: INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS,
    });
  });

  it('noteProgress 在没有失败计数时是 no-op(热路径每条消息都会调)', () => {
    const g = createGuard();
    g.guard.noteProgress(SID);
    g.guard.noteProgress(SID);
    const decision = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
    expect(decision.action).toBe('resume');
    if (decision.action === 'resume') expect(decision.attempt).toBe(1);
  });

  it('真实用户消息也重置连续计数(人工介入是新起点)', () => {
    const g = createGuard();
    for (let i = 0; i < INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS; i++) {
      const decision = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
      expect(decision.action).toBe('resume');
      if (decision.action === 'resume') {
        expect(g.guard.noteProgress(SID, decision.attemptToken)).toBe(true);
      }
    }
    expect(g.guard.onInterruptedTurn(SID, runInterruptedTurn(g)).action).toBe('exhausted');
    g.guard.noteUserSend(SID);
    const decision = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
    expect(decision.action).toBe('resume');
    if (decision.action === 'resume') {
      expect(decision.episodeAttempt).toBe(1);
      expect(decision.attempt).toBe(1);
    }
  });

  it('真人接管后拒绝旧 attempt 的迟到进展', () => {
    const g = createGuard();
    const first = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
    expect(first.action).toBe('resume');
    if (first.action !== 'resume') return;

    g.guard.noteUserSend(SID);

    expect(g.guard.noteProgress(SID, first.attemptToken)).toBe(false);
    const next = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
    expect(next.action).toBe('resume');
    if (next.action === 'resume') {
      expect(next.attempt).toBe(1);
      expect(next.episodeAttempt).toBe(1);
    }
  });

  it('每次重连都带退避,连续重试不被最小间隔掐死', () => {
    const g = createGuard();
    const first = g.guard.onInterruptedTurn(SID, g.now());
    expect(first.action === 'resume' && first.delayMs).toBe(3_000);
    g.guard.noteTurnStarted(SID); // 新 turn 起来又立刻被打断
    const second = g.guard.onInterruptedTurn(SID, g.now());
    // 旧实现有 30s min-interval,这里会变成 exhausted —— 那会让「连续 5 次」永远只跑到 1 次。
    expect(second.action).toBe('resume');
    expect(second.action === 'resume' && second.delayMs).toBe(6_000);
  });

  it('skips while a previous resume is still pending (重复投递的 error 不连发)', () => {
    const g = createGuard();
    const erroredAt = runInterruptedTurn(g);
    expect(g.guard.onInterruptedTurn(SID, erroredAt).action).toBe('resume');
    expect(g.guard.onInterruptedTurn(SID, erroredAt)).toEqual({ action: 'skip', why: 'pending' });
  });

  it('迟到的旧 status 起始事件不会清掉已排期的自动续跑', () => {
    const g = createGuard();
    const first = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
    expect(first.action).toBe('resume');
    if (first.action !== 'resume') throw new Error('expected first resume');

    // terminal error 后 provider 可能补发旧 status(isRunning=true)。它没有 host token，
    // 不能冒领下一次自动续跑的 pending；只有 tokened event / 显式失败路径才能清理。
    g.guard.noteTurnStarted(SID, { clearPending: false });
    expect(g.guard.onInterruptedTurn(SID, g.now())).toEqual({ action: 'skip', why: 'pending' });
    expect(g.guard.noteAttemptEvent(SID, first.attemptToken)).toBe(true);
  });

  it('noteResumeSendFailed clears pending so the next error can be decided again', () => {
    const g = createGuard();
    const first = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
    expect(first.action).toBe('resume');
    if (first.action !== 'resume') throw new Error('expected resume');
    expect(g.guard.noteResumeSendFailed(SID, first.attemptToken)).toBe(true);
    const again = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
    expect(again.action, '不再卡在 pending').toBe('resume');
    // 计数不回退(安全方向):失败的那次仍然算一次。
    if (again.action === 'resume') expect(again.attempt).toBe(2);
  });

  it('派发失败后 token 失效，后续无 token 的自动 turn 产出仍能重置连续计数', () => {
    const g = createGuard();
    const first = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
    expect(first.action).toBe('resume');
    if (first.action !== 'resume') throw new Error('expected first resume');

    expect(g.guard.noteResumeSendFailed(SID, first.attemptToken)).toBe(true);
    expect(g.guard.noteProgress(SID)).toBe(true);
    const next = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
    expect(next.action).toBe('resume');
    if (next.action === 'resume') expect(next.attempt).toBe(1);
  });

  it('a tokened provider event clears pending even without status(isRunning=true)', () => {
    const g = createGuard();
    const first = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
    expect(first.action).toBe('resume');
    if (first.action !== 'resume') throw new Error('expected first resume');

    expect(g.guard.noteAttemptEvent(SID, first.attemptToken)).toBe(true);
    const second = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
    expect(second.action).toBe('resume');
    if (second.action === 'resume') expect(second.attempt).toBe(2);
  });

  it('retires a settled attempt owner before accepting untagged automatic progress', () => {
    const g = createGuard();
    const first = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
    expect(first.action).toBe('resume');
    if (first.action !== 'resume') throw new Error('expected first resume');

    expect(g.guard.noteAttemptEvent(SID, first.attemptToken)).toBe(true);
    expect(g.guard.noteAttemptSettled(SID, first.attemptToken)).toBe(true);
    expect(g.guard.noteProgress(SID, first.attemptToken)).toBe(false);
    expect(g.guard.noteProgress(SID)).toBe(true);

    const next = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
    expect(next.action).toBe('resume');
    if (next.action === 'resume') expect(next.attempt).toBe(1);
  });

  it('allows consecutive terminal-only failures to consume the budget', () => {
    const g = createGuard();
    const attempts: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const decision = g.guard.onInterruptedTurn(SID, g.now());
      expect(decision.action).toBe('resume');
      if (decision.action !== 'resume') return;
      attempts.push(decision.attempt);
      // Simulate a provider that reports terminal error directly and never emits status(true).
      g.guard.noteAttemptEvent(SID, decision.attemptToken);
    }
    expect(attempts).toEqual([1, 2, 3]);
  });

  it('ignores a stale tokened event after a newer attempt or user intervention', () => {
    const g = createGuard();
    const first = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
    expect(first.action).toBe('resume');
    if (first.action !== 'resume') throw new Error('expected first resume');
    g.guard.noteAttemptEvent(SID, first.attemptToken);

    g.guard.noteUserSend(SID);
    expect(g.guard.noteAttemptEvent(SID, first.attemptToken)).toBe(false);
    const fresh = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
    expect(fresh.action).toBe('resume');
    if (fresh.action === 'resume') expect(fresh.attempt).toBe(1);
  });

  it('迟到的旧 attempt 不能清掉当前新 attempt', () => {
    const g = createGuard();
    const first = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
    expect(first.action).toBe('resume');
    if (first.action !== 'resume') throw new Error('expected first resume');

    g.guard.noteTurnStarted(SID);
    const second = g.guard.onInterruptedTurn(SID, g.now());
    expect(second.action).toBe('resume');
    if (second.action !== 'resume') throw new Error('expected second resume');

    expect(g.guard.noteResumeSendFailed(SID, first.attemptToken)).toBe(false);
    expect(g.guard.isCurrentAttempt(SID, second.attemptToken)).toBe(true);
    expect(g.guard.noteResumeSendFailed(SID, second.attemptToken)).toBe(true);
  });

  it('skips when the user already sent something after the error (绝不插队)', () => {
    const g = createGuard();
    const erroredAt = runInterruptedTurn(g);
    g.tick(1_000);
    g.guard.noteUserSend(SID);
    expect(g.guard.onInterruptedTurn(SID, erroredAt)).toEqual({
      action: 'skip',
      why: 'superseded',
    });
  });

  it('skips when a new turn already started after the error', () => {
    const g = createGuard();
    const erroredAt = runInterruptedTurn(g);
    g.tick(1_000);
    g.guard.noteTurnStarted(SID);
    expect(g.guard.onInterruptedTurn(SID, erroredAt)).toEqual({
      action: 'skip',
      why: 'superseded',
    });
  });

  it('noteSessionReset 清零连续计数并让已排期的续跑作废', () => {
    const g = createGuard();
    const erroredAt = runInterruptedTurn(g);
    expect(g.guard.onInterruptedTurn(SID, erroredAt).action).toBe('resume');
    g.tick(1_000);
    g.guard.noteSessionReset(SID); // /clear 或 abort
    expect(g.guard.onInterruptedTurn(SID, erroredAt)).toEqual({
      action: 'skip',
      why: 'superseded',
    });
    const fresh = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
    expect(fresh.action === 'resume' && fresh.attempt, '计数已归零').toBe(1);
  });

  it('kill switch disables the guard entirely', () => {
    const g = createGuard({ enabled: false });
    expect(g.guard.onInterruptedTurn(SID, runInterruptedTurn(g))).toEqual({
      action: 'skip',
      why: 'disabled',
    });
  });

  it('keeps per-session accounting isolated', () => {
    const g = createGuard();
    const other = 'session-2';
    for (let i = 0; i < INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS; i++) {
      g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
    }
    expect(g.guard.onInterruptedTurn(SID, runInterruptedTurn(g)).action).toBe('exhausted');
    // 另一个任务自己的账:第一次照常放行。
    const otherDecision = g.guard.onInterruptedTurn(other, g.now());
    expect(otherDecision.action).toBe('resume');
    if (otherDecision.action === 'resume') expect(otherDecision.sessionTotal).toBe(1);
  });

  // 依据：实机排查（2026-12-01）—— 长时间运行的 PR 跟进 / 长任务在高频 30s 过载下会被永久累计的
  // episodeAttempts 锁死，且后台定时任务开启新轮次时连 consecutiveAttempts 也不重置。
  // 覆盖缺口：此前无滑动窗口滑出恢复、noteAutomaticTurn、及 acp-overloaded 放行回归覆盖。
  // 最小失败输入与 tier：unit，注入单调时钟纯内存断言。
  it('slides expired episode attempts out of the window so long-lived sessions recover', () => {
    const g = createGuard();
    for (let round = 0; round < INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS; round++) {
      const decision = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
      expect(decision.action).toBe('resume');
      if (decision.action === 'resume') g.guard.noteProgress(SID, decision.attemptToken);
    }
    expect(g.guard.onInterruptedTurn(SID, runInterruptedTurn(g))).toMatchObject({
      action: 'exhausted',
      reason: 'episode',
      episodeAttempts: INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS,
    });
    expect(g.guard.isBudgetExhausted(SID)).toBe(true);

    // 超过滑动时间窗后旧过载记录滑出，无需人工发话也可恢复自动续跑。
    g.tick(INTERRUPTED_TURN_EPISODE_WINDOW_MS + 1);
    expect(g.guard.isBudgetExhausted(SID)).toBe(false);
    const recovered = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
    expect(recovered).toMatchObject({
      action: 'resume',
      attempt: 1,
      episodeAttempt: 1,
    });
  });

  it('noteAutomaticTurn resets consecutive failures for a fresh automated turn without bypassing the sliding episode cap', () => {
    const g = createGuard();
    // 先把连续失败打满 5 次（此时 episode 窗口还远未到 20 上限）。
    for (let i = 0; i < INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS; i++) {
      expect(g.guard.onInterruptedTurn(SID, runInterruptedTurn(g)).action).toBe('resume');
    }
    expect(g.guard.onInterruptedTurn(SID, runInterruptedTurn(g))).toMatchObject({
      action: 'exhausted',
      reason: 'consecutive',
    });

    // 新一轮定时任务到达：连续失败归零，保留同一窗口内的 episode 累计。
    g.guard.noteAutomaticTurn(SID);
    expect(g.guard.isBudgetExhausted(SID)).toBe(false);
    const nextRun = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
    expect(nextRun).toMatchObject({
      action: 'resume',
      attempt: 1,
      episodeAttempt: INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS + 1,
    });

    // 若在窗口内把剩余 episode 额度全部耗尽，再次 noteAutomaticTurn 也不能突破窗口硬上限。
    for (let i = INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS + 1; i < INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS; i++) {
      const d = g.guard.onInterruptedTurn(SID, runInterruptedTurn(g));
      expect(d.action).toBe('resume');
      if (d.action === 'resume') g.guard.noteProgress(SID, d.attemptToken);
    }
    expect(g.guard.onInterruptedTurn(SID, runInterruptedTurn(g))).toMatchObject({
      action: 'exhausted',
      reason: 'episode',
    });
    g.guard.noteAutomaticTurn(SID);
    expect(g.guard.onInterruptedTurn(SID, runInterruptedTurn(g))).toMatchObject({
      action: 'exhausted',
      reason: 'episode',
      consecutiveAttempts: 0,
      episodeAttempts: INTERRUPTED_TURN_MAX_EPISODE_ATTEMPTS,
    });
  });

  it('allows acp-overloaded through isInterruptedTurnError like upstream-overload', () => {
    expect(isInterruptedTurnError({ reason: 'acp-overloaded', errorStatus: 529, message: 'The plugin engine service is currently overloaded.' })).toBe(true);
  });

  // 测试价值
  // - 生产入口与可观察结果：isInterruptedTurnError；单来源 ACP 会话遇到未结构化分类的瞬时网络/5xx
  //   错误（reason: 'acp-request-failed'）时自动进入退避续跑，确定性失败（权限拒绝、上下文超限、
  //   4xx/限额、安全策略拒答、OAuth 账号池耗尽）保持拒绝不误重试。
  // - Bug／规则依据：2026-12-02 排查 Antigravity ACP 502 Bad Gateway 发现 isInterruptedTurnError
  //   一刀切拒绝所有非白名单 reason，导致 acp-request-failed 永远走不到网络/过载判定。
  // - 现有覆盖缺口：已有用例仅覆盖 acp-overloaded，未覆盖 acp-request-failed。
  // - 最小失败输入：{ reason: 'acp-request-failed', message: '... Bad Gateway' }。
  // - tier：unit（纯函数表驱动）。
  it.each([
    [
      'ACP Bad Gateway 瞬时网关错误放行自动续跑',
      {
        reason: 'acp-request-failed',
        message: 'ACP session/prompt failed (-32603): agent executor error: generating and executing: request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": Bad Gateway',
      },
      true,
    ],
    [
      'ACP 503 状态码放行自动续跑',
      { reason: 'acp-request-failed', errorStatus: 503, message: 'Service temporarily unavailable' },
      true,
    ],
    [
      'ACP ECONNRESET 连接重置放行自动续跑',
      { reason: 'acp-request-failed', message: 'ACP session/prompt failed (-32603): read ECONNRESET' },
      true,
    ],
    [
      'ACP 上游瞬时 NOT_FOUND (code 404): Requested entity was not found 放行自动续跑',
      {
        reason: 'acp-request-failed',
        message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
      },
      true,
    ],
    [
      'ACP 上游瞬时 NOT_FOUND 附带 errorStatus 404 同样放行自动续跑',
      {
        reason: 'acp-request-failed',
        errorStatus: 404,
        message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
      },
      true,
    ],
    [
      'ACP 普通 404（非 Requested entity was not found）不自动续跑',
      { reason: 'acp-request-failed', errorStatus: 404, message: 'ACP session/prompt failed (-32603): Model not found' },
      false,
    ],
    [
      'ACP 404 带 model_not_found sdkError 不自动续跑',
      {
        reason: 'acp-request-failed',
        errorStatus: 404,
        sdkError: 'model_not_found',
        message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
      },
      false,
    ],
    [
      '非 acp-request-failed 即使文案含 NOT_FOUND (code 404) 也不放行',
      {
        errorStatus: 404,
        message: 'NOT_FOUND (code 404): Requested entity was not found.',
      },
      false,
    ],
    [
      'ACP 非 404 的 4xx（如 400）即使文案含 NOT_FOUND 也不放行',
      {
        reason: 'acp-request-failed',
        errorStatus: 400,
        message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
      },
      false,
    ],
    [
      'ACP 权限拒绝不自动续跑',
      { reason: 'acp-request-failed', message: 'ACP session/prompt failed (-32603): User denied permission' },
      false,
    ],
    [
      'ACP 上下文超限不自动续跑',
      { reason: 'acp-request-failed', message: 'ACP session/prompt failed (-32603): Prompt too long for context window' },
      false,
    ],
    [
      'ACP 429 限流不进入秒级网络续跑',
      { reason: 'acp-request-failed', errorStatus: 429, message: 'Rate limit exceeded' },
      false,
    ],
    [
      'ACP usageLimit 限额交由额度重置等待，不进入秒级续跑',
      { reason: 'acp-request-failed', usageLimit: true, message: '502 Bad Gateway' },
      false,
    ],
    [
      'ACP OAuth 账号池不可用不进入秒级续跑',
      { reason: 'acp-request-failed', errorStatus: 503, message: '503 no available oauth accounts' },
      false,
    ],
    [
      '已结构化分类的 acp-auth-required 仍不放行',
      { reason: 'acp-auth-required', message: '502 Bad Gateway' },
      false,
    ],
    [
      '已结构化分类的 acp-usage-limit 仍不放行',
      { reason: 'acp-usage-limit', message: '502 Bad Gateway' },
      false,
    ],
    [
      'ACP 瞬时 NOT_FOUND (code 404): Requested entity was not found. 放行自动续跑 (#14975)',
      {
        reason: 'acp-request-failed',
        errorStatus: 404,
        message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
      },
      true,
    ],
    [
      'ACP 无 status 的 Requested entity was not found. 仍放行自动续跑 (#14975)',
      {
        reason: 'acp-request-failed',
        message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
      },
      true,
    ],
    [
      '确定性 404 (model_not_found) 不自动续跑',
      { reason: 'acp-request-failed', errorStatus: 404, message: 'HTTP 404: model_not_found' },
      false,
    ],
    [
      '普通 404 Not Found 不自动续跑',
      { reason: 'acp-request-failed', errorStatus: 404, message: 'HTTP 404 Not Found' },
      false,
    ],
    [
      '非 404 的 400 状态码不越过 4xx 护栏',
      { reason: 'acp-request-failed', errorStatus: 400, message: 'Requested entity was not found.' },
      false,
    ],
    [
      '无 sdkError 但正文显式携带 model_not_found 时不触发 404 entity-not-found 例外',
      {
        reason: 'acp-request-failed',
        errorStatus: 404,
        message: 'HTTP 404 model_not_found: Requested entity was not found.',
      },
      false,
    ],
    [
      '正向防回归：含 /models/gemini-2.5-pro:streamGenerateContent URL 的 NOT_FOUND (code 404): Requested entity was not found. 仍放行 (#14975)',
      {
        reason: 'acp-request-failed',
        errorStatus: 404,
        message: 'ACP session/prompt failed (-32603): agent executor error: Post "https://daily-cloudcode-pa.googleapis.com/v1internal/models/gemini-2.5-pro:streamGenerateContent?alt=sse": NOT_FOUND (code 404): Requested entity was not found.',
      },
      true,
    ],
  ])('acp-request-failed 判定：%s', (_label, signals, expected) => {
    expect(isInterruptedTurnError(signals)).toBe(expected);
  });

  // 测试价值
  // - 生产入口与可观察结果：isInterruptedTurnError；显式结构化确定性分类（sdkError / codexErrorInfo）
  //   优先于文本兼容白名单（含 404 Requested entity was not found 例外与 Bad Gateway/503 兜底），
  //   防止确定性模型缺失/权限/配额/非法请求失败被误判为可自动续跑。
  // - Bug／规则依据：PR #15022 P1 review 指出 `sdkError: 'model_not_found'` 会在 404
  //   Requested entity was not found 分支前漏出，且确定性分类需按不变量成族拦截。
  // - 现有覆盖缺口：已有用例仅覆盖 8 个旧 sdkError 与部分 codexErrorInfo，未覆盖新增确定性分类及与 404/503 文案叠加。
  // - 最小失败输入：`{ reason: 'acp-request-failed', sdkError: 'model_not_found', errorStatus: 404, message: 'NOT_FOUND (code 404): Requested entity was not found.' }`。
  // - tier：unit（纯函数表驱动）。
  it.each([
    [
      'sdkError=model_not_found + 404 + Requested entity was not found. 拒绝自动续跑',
      {
        reason: 'acp-request-failed',
        sdkError: 'model_not_found',
        errorStatus: 404,
        message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
      },
    ],
    [
      'sdkError=model_not_found 无 errorStatus + Requested entity was not found. 拒绝自动续跑',
      {
        sdkError: 'model_not_found',
        message: 'NOT_FOUND: Requested entity was not found.',
      },
    ],
    ...[
      'user_model_access_denied',
      'invalid_request_error',
      'account_on_hold',
      'max_output_tokens',
      'agent_start_failed',
    ].flatMap((sdkError): Array<[string, Parameters<typeof isInterruptedTurnError>[0]]> => [
      [
        `sdkError=${sdkError} 即使带 404 Requested entity was not found. 也拒绝`,
        {
          reason: 'acp-request-failed',
          sdkError,
          errorStatus: 404,
          message: 'NOT_FOUND (code 404): Requested entity was not found.',
        },
      ],
      [
        `sdkError=${sdkError} 即使带 503/Bad Gateway 文案也拒绝`,
        {
          reason: 'acp-request-failed',
          sdkError,
          errorStatus: 503,
          message: '502 Bad Gateway',
        },
      ],
    ]),
    ...[
      'contextWindowExceeded',
      'sessionBudgetExceeded',
      'unauthorized',
      'badRequest',
      'sandboxError',
      'threadRollbackFailed',
    ].flatMap((codexErrorInfo): Array<[string, Parameters<typeof isInterruptedTurnError>[0]]> => [
      [
        `codexErrorInfo=${codexErrorInfo} 即使带 404 Requested entity was not found. 也拒绝`,
        {
          codexErrorInfo,
          errorStatus: 404,
          message: 'NOT_FOUND (code 404): Requested entity was not found.',
        },
      ],
      [
        `codexErrorInfo=${codexErrorInfo} 即使带 503/Bad Gateway 文案也拒绝`,
        {
          codexErrorInfo,
          errorStatus: 503,
          message: '502 Bad Gateway',
        },
      ],
    ]),
  ])('显式确定性分类优先于文本兼容白名单：%s', (_label, signals) => {
    expect(isInterruptedTurnError(signals)).toBe(false);
  });

  // 测试价值
  // - 生产入口与可观察结果：isInterruptedTurnError / isAcpTransientEntityNotFoundError；
  //   在 #15060 基础上收紧两条安全边界：当调用方提供 providerId 时必须属于 Antigravity 家族；
  //   当运行时显式标明全新无进展/未恢复会话（hasRecoverableSessionContext: false）时单来源不自动重试。
  // - Bug／规则依据：避免非 Antigravity ACP 引擎或全新会话首拍配置/模型错误被误重试。
  // - 现有覆盖缺口：#15060 的 acp-request-failed 矩阵未覆盖 providerId 作用域与全新首拍上下文边界。
  // - 最小失败输入：{ reason: 'acp-request-failed', providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
  //   hasRecoverableSessionContext: false, message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.' }。
  // - tier：unit（纯函数表驱动）。
  it.each([
    [
      '本地 Antigravity ACP 已有可恢复上下文触发瞬态 404 放行自动续跑',
      {
        reason: 'acp-request-failed',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        hasRecoverableSessionContext: true,
        message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
      },
      true,
      true,
    ],
    [
      '远端/多账号作用域 Antigravity ACP 带 errorStatus=404 放行自动续跑',
      {
        reason: 'acp-request-failed',
        providerId: 'remote:mac-1:acp-plugin:_root__cindy-antigravity-acp:agy~acct2',
        hasRecoverableSessionContext: true,
        errorStatus: 404,
        message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
      },
      true,
      true,
    ],
    [
      '全新 Antigravity 会话首拍（hasRecoverableSessionContext=false）单来源不自动重试但保留 Bot 候选识别',
      {
        reason: 'acp-request-failed',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        hasRecoverableSessionContext: false,
        message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
      },
      true,
      false,
    ],
    [
      '非 Antigravity ACP 引擎不放行 404',
      {
        reason: 'acp-request-failed',
        providerId: 'acp-plugin:_root__other-plugin:dsh',
        hasRecoverableSessionContext: true,
        message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
      },
      false,
      false,
    ],
    [
      '非 ACP / 自定义网关引擎不放行 404',
      {
        reason: 'acp-request-failed',
        providerId: 'custom-gateway',
        hasRecoverableSessionContext: true,
        errorStatus: 404,
        message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
      },
      false,
      false,
    ],
    [
      'Antigravity 非目标形态的确定性 404（模型不存在/路径错误）不放行',
      {
        reason: 'acp-request-failed',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        hasRecoverableSessionContext: true,
        errorStatus: 404,
        message: 'ACP session/prompt failed (-32603): HTTP 404: models/gemini-nonexistent is not found',
      },
      false,
      false,
    ],
    [
      'Antigravity 鉴权或模型未找到标签仍拦截不重试',
      {
        reason: 'acp-request-failed',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        hasRecoverableSessionContext: true,
        sdkError: 'model_not_found',
        message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
      },
      true,
      false,
    ],
    [
      'Antigravity 结构化 errorStatus 为 403/429 等非 404 状态码仍拦截',
      {
        reason: 'acp-request-failed',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        hasRecoverableSessionContext: true,
        errorStatus: 403,
        message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
      },
      false,
      false,
    ],
    [
      '已分类的 acp-auth-required 即使含同文案也不放行',
      {
        reason: 'acp-auth-required',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        hasRecoverableSessionContext: true,
        message: 'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
      },
      false,
      false,
    ],
  ])('Antigravity ACP 瞬态 404 边界：%s', (_label, signals, expectedClassifier, expectedAutoResume) => {
    expect(isAcpTransientEntityNotFoundError(signals)).toBe(expectedClassifier);
    expect(isInterruptedTurnError(signals)).toBe(expectedAutoResume);
  });

  // 测试价值
  // - 生产入口与可观察结果：shouldPreserveWaitingRuntimeRebuildAutoResume 与 InterruptedTurnAutoResumeGuard.hasObservedProgress；
  //   ACP 终态错误 250ms terminal-error drain 自关闭时必须保留同实例的待触发退避续跑，而用户/产品直关
  //   （closedByRuntime=false 或 requested）与跨实例关闭必须拆除；守卫准确区分已产生实质进展的会话与重置后的会话。
  // - Bug／规则依据：ACP 终态 error 不补发 paired done，Session 250ms 后会 closeFromRuntime 销毁坏进程，
  //   若 captureCloseContext 不保活等待中的退避续跑，3s 自动续跑会被提前撕毁。
  // - 现有覆盖缺口：此前仅测试 continuation-only 续跑跨 unexpected close，未覆盖一般 runtime self-close 与进展记忆。
  // - 最小失败输入：closeReason='unexpected' + closedByRuntime=true + 持有同实例 lease 与 live schedule。
  // - tier：unit。
  it('preserves waiting auto-resume across exact-instance runtime self-close only', () => {
    const valid = {
      closeReason: 'unexpected',
      closedByRuntime: true,
      leasedAttemptToken: 3,
      guardIsCurrentAttempt: true,
      bookIsCurrentAttempt: true,
      coordinatorAttemptToken: 3,
      hasLiveSchedule: true,
    };
    expect(shouldPreserveWaitingRuntimeRebuildAutoResume(valid)).toBe(true);
    for (const invalid of [
      { closeReason: 'requested' },
      { closeReason: 'agent-switch' },
      { closedByRuntime: false },
      { leasedAttemptToken: undefined },
      { guardIsCurrentAttempt: false },
      { bookIsCurrentAttempt: false },
      { coordinatorAttemptToken: 4 },
      { hasLiveSchedule: false },
    ]) {
      expect(shouldPreserveWaitingRuntimeRebuildAutoResume({ ...valid, ...invalid })).toBe(false);
    }
  });

  it('tracks hasObservedProgress across follow-up user sends and clears it on session reset', () => {
    const g = createGuard();
    expect(g.guard.hasObservedProgress(SID)).toBe(false);
    g.guard.noteUserSend(SID);
    expect(g.guard.hasObservedProgress(SID)).toBe(false);
    expect(g.guard.noteProgress(SID)).toBe(true);
    expect(g.guard.hasObservedProgress(SID)).toBe(true);
    // Subsequent user follow-up on an already productive session keeps recoverable context.
    g.guard.noteUserSend(SID);
    expect(g.guard.hasObservedProgress(SID)).toBe(true);
    // Explicit reset (/clear / abort) clears it back to false.
    g.guard.noteSessionReset(SID);
    expect(g.guard.hasObservedProgress(SID)).toBe(false);
    expect(ACP_TRANSIENT_ENTITY_NOT_FOUND_MAX_CONSECUTIVE_ATTEMPTS).toBe(2);
  });

  it('does not let partial output (noteProgress) reset safetyRefusalAttempts until source switches or turn resets', () => {
    const g = createGuard();
    g.guard.noteUserSend(SID);

    // Single-model cap (1): partial output during retry #1 must NOT reset the safety refusal counter.
    const first = g.guard.onInterruptedTurn(SID, g.now(), {
      maxConsecutiveAttempts: 1,
      countAsSafetyRefusal: true,
    });
    expect(first).toMatchObject({ action: 'resume', attempt: 1 });
    if (first.action !== 'resume') throw new Error('expected resume');
    expect(g.guard.noteProgress(SID, first.attemptToken)).toBe(true);
    g.guard.noteAttemptSettled(SID, first.attemptToken);

    const secondSingle = g.guard.onInterruptedTurn(SID, g.now(), {
      maxConsecutiveAttempts: 1,
      countAsSafetyRefusal: true,
    });
    expect(secondSingle).toMatchObject({ action: 'exhausted', reason: 'consecutive', consecutiveAttempts: 1 });

    // Smart-routing/Bot cap (2): second refusal still advances to attempt 2 even after partial output.
    const secondRouted = g.guard.onInterruptedTurn(SID, g.now(), {
      maxConsecutiveAttempts: 2,
      countAsSafetyRefusal: true,
    });
    expect(secondRouted).toMatchObject({ action: 'resume', attempt: 2 });
    if (secondRouted.action !== 'resume') throw new Error('expected resume');

    // Switching source resets the per-model safety refusal counter so the new model gets its own retry budget.
    g.guard.noteSourceSwitched(SID, secondRouted.attemptToken);
    g.guard.noteAttemptSettled(SID, secondRouted.attemptToken);
    const newModelFirst = g.guard.onInterruptedTurn(SID, g.now(), {
      maxConsecutiveAttempts: 2,
      countAsSafetyRefusal: true,
    });
    expect(newModelFirst).toMatchObject({ action: 'resume', attempt: 1 });
  });

  it('keeps the ordinary reconnect budget intact after a safety-refusal clean retry', () => {
    const g = createGuard();
    g.guard.noteUserSend(SID);
    const refusal = g.guard.onInterruptedTurn(SID, g.now(), { maxConsecutiveAttempts: 2, countAsSafetyRefusal: true });
    expect(refusal).toMatchObject({ action: 'resume', attempt: 1 });
    if (refusal.action !== 'resume') throw new Error('expected resume');
    g.guard.noteAttemptSettled(SID, refusal.attemptToken);

    // A later overload on the same source starts at attempt 1, not one step into its budget.
    const overload = g.guard.onInterruptedTurn(SID, g.now(), { maxConsecutiveAttempts: 2 });
    expect(overload).toMatchObject({ action: 'resume', attempt: 1, maxAttempts: 2 });
  });
});
