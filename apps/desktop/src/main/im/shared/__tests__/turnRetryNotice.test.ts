import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { autoReviewUnavailablePromptLine, permissionPromptDescription } from '../autoReviewUnavailablePrompt';
import { CODEX_MODEL_ACCESS_DENIED_MESSAGE } from '@cindy/maker-shared/model-access-error';
import { setMainLocale } from '../../../i18n.desktop';

import {
  extractRemoteAgentErrorCode,
  isQuotaExhaustionFailure,
  isRemoteAgentFailure,
  openAiSubscriptionReconnectNotice,
  overloadFailureNotice,
  overloadRetryNotice,
  countsAsInTurnOverloadRetry,
  quotaFailureNoticePrefix,
  remoteAgentFailureLogReason,
  subscriptionAccountErrorNotice,
  terminalErrorNotice,
  terminalErrorText,
  turnRetryNotice,
} from '../turnRetryNotice';


beforeEach(() => setMainLocale('zh-CN'));
afterEach(() => setMainLocale('en'));

it('preserves explicit Codex model access denial in terminal notices', () => {
  expect(terminalErrorText({
    message: CODEX_MODEL_ACCESS_DENIED_MESSAGE,
    reason: 'model_unavailable', errorStatus: 403,
  })).toContain('无权访问此模型');
});

it.each([undefined, 'budget', 'rate-limit', 'session-breaker', 'dispatch-not-accepted', 'dispatch-error'])(
  'uses neutral silent-stop IM copy for cause %s', silentStopFailureCause => {
    expect(terminalErrorText({ reason: 'silent-stop-exhausted', silentStopFailureCause }))
      .toBe('检测到空响应，自动续跑已暂停。');
  },
);

it('explains unsupported audio input without hiding other unsupported parameters', () => {
  const unsupported = 'Audio input is not supported for this request.';
  const failure = (message: string, code: string | null = 'unsupported_parameter') => ({
    message: JSON.stringify({
      type: 'error',
      error: { message, type: 'invalid_request_error', param: 'input', code },
      status: 400,
    }),
  });
  expect(terminalErrorText(failure(unsupported))).toContain('转成文字');
  expect(terminalErrorText(failure('Audio input is not available.', null))).toContain('转成文字');
  expect(terminalErrorText({ message: unsupported })).toContain('转成文字');
  const other = failure('Audio output is not supported for this request.');
  expect(terminalErrorText(other)).toBe(other.message);
});

describe('turnRetryNotice', () => {
  it.each(['telegram', 'wechat'])('localizes missing review models for %s without widening permissions', (channel) => {
    const text = turnRetryNotice({ message: '[AUTO_REVIEW_NO_AVAILABLE_MODEL] PRIVATE_EXCEPTION' }, { channel });
    expect(text).toContain('模型供应商');
    expect(text).toContain('辅助模型');
    expect(text).not.toMatch(/PRIVATE_EXCEPTION|完全访问/);
  });
  it('localizes confirmed retries and preserves the outer overload budget', () => {
    const retry = { message: 'Private provider detail', willRetry: true, isTerminal: false };
    expect(turnRetryNotice(retry)).toBe('正在自动重试');
    expect(turnRetryNotice({ ...retry, retryAttempt: 1, maxRetries: 4 })).toBe('正在自动重试 · 1/4');
    expect(turnRetryNotice({ ...retry, isTerminal: true })).toBeNull();
    expect(turnRetryNotice({ ...retry, willRetry: false })).toBeNull();
    const capacity = { ...retry, message: 'Selected model is at capacity.' };
    expect(turnRetryNotice({ ...capacity, retryAttempt: 2, maxRetries: 4 }))
      .toBe('模型服务繁忙，正在自动重试（2/4）…');
    expect(turnRetryNotice({ ...retry, reason: 'terminal-rate-limit-retry', retryAttempt: 2, maxRetries: 4 }))
      .toBe('请求受到限流，正在自动重试（2/4）…');
    expect(turnRetryNotice({ ...capacity, retryProgressOnly: true })).toBe(turnRetryNotice(capacity));
    expect(countsAsInTurnOverloadRetry({ ...capacity, retryProgressOnly: true })).toBe(false);
    expect(countsAsInTurnOverloadRetry(capacity)).toBe(true);
  });

  it('终态 429 外层重投 → 渠道侧限流进度', () => {
    expect(
      turnRetryNotice({
        message:
          'exceeded retry limit, last status: 429 Too Many Requests (rate-limit-retry 1/2)',
        reason: 'terminal-rate-limit-retry',
      }),
    ).toBe('请求受到限流，正在自动重试（1/2）…');
  });

  it('reason 与 marker 必须同时命中，普通 429 仍保持静默', () => {
    expect(
      turnRetryNotice({
        message: 'provider failed (rate-limit-retry 1/2)',
        reason: 'other-reason',
      }),
    ).toBeNull();
    expect(
      turnRetryNotice({
        message: 'HTTP 429 Too Many Requests',
        reason: 'terminal-rate-limit-retry',
      }),
    ).toBeNull();
    expect(turnRetryNotice({ message: 'rate limit exceeded', errorStatus: 429 })).toBeNull();
  });

  it('继续覆盖原有过载进度', () => {
    expect(
      turnRetryNotice({
        message: 'Selected model is at capacity. (auto-retry 2/4)',
      }),
    ).toBe('模型服务繁忙，正在自动重试（2/4）…');
  });
});

describe('overloadRetryNotice', () => {
  it('带次数的 Codex 容量重投 → 带进度的中文提示', () => {
    expect(
      overloadRetryNotice({
        message: 'Selected model is at capacity. Please try a different model. (auto-retry 2/4)',
      }),
    ).toBe('模型服务繁忙，正在自动重试（2/4）…');
  });

  it('Claude SDK 的 529 重试同样命中(状态码优先于文本)', () => {
    expect(
      overloadRetryNotice({
        message: 'SDK API request failed: overloaded (HTTP 529) (auto-retry 3/10)',
        errorStatus: 529,
      }),
    ).toBe('模型服务繁忙，正在自动重试（3/10）…');
  });

  it('拿不到次数时不编造分母', () => {
    expect(overloadRetryNotice({ message: 'model is at capacity' })).toBe(
      '模型服务繁忙，正在自动重试…',
    );
  });

  it('非过载的非终止 error 保持静默', () => {
    expect(overloadRetryNotice({ message: 'stream disconnected (Reconnecting 1/3)' })).toBeNull();
    expect(overloadRetryNotice({ message: 'rate limit exceeded', errorStatus: 429 })).toBeNull();
    expect(overloadRetryNotice({ message: '缓存 capacity 已满' })).toBeNull();
  });

  it('形状异常一律静默, 不抛', () => {
    expect(overloadRetryNotice(null)).toBeNull();
    expect(overloadRetryNotice(undefined)).toBeNull();
    expect(overloadRetryNotice('at capacity')).toBeNull();
    expect(overloadRetryNotice({})).toBeNull();
    expect(overloadRetryNotice({ message: 42 })).toBeNull();
  });

  it('结构化 codexErrorInfo 命中时不依赖文案措辞', () => {
    expect(
      overloadRetryNotice({
        message: 'The upstream declined this request. (auto-retry 2/4)',
        codexErrorInfo: 'serverOverloaded',
      }),
    ).toBe('模型服务繁忙，正在自动重试（2/4）…');
    expect(overloadRetryNotice({ codexErrorInfo: 'serverOverloaded' })).toBe(
      '模型服务繁忙，正在自动重试…',
    );
  });

  it('非过载的结构化 tag 保持静默', () => {
    expect(
      overloadRetryNotice({ message: 'stream gone', codexErrorInfo: 'responseStreamDisconnected' }),
    ).toBeNull();
    expect(overloadRetryNotice({ message: 'boom', codexErrorInfo: 'usageLimitExceeded' })).toBeNull();
  });
});

describe('overloadFailureNotice', () => {
  it('过载终态 → 指明「在这里重发」而不是桌面端重试', () => {
    const notice = overloadFailureNotice(
      'Selected model is at capacity. Please try a different model.',
    );
    expect(notice).not.toBeNull();
    expect(notice).toContain('在这里重发这条消息');
    expect(notice).toContain('不会回到这条消息里');
  });

  it('不声称重试过: 终态也可能来自"已有产出所以不重投"', () => {
    const notice = overloadFailureNotice(
      'Selected model is at capacity. Please try a different model.',
    );
    expect(notice).not.toMatch(/重试多次|多次重试|重试.*仍未成功/);
    expect(notice).toContain('上游暂时没有可用容量');
  });

  it('非过载错误沿用原文(返回 null 让调用方不改写)', () => {
    expect(overloadFailureNotice('process exited with code 1')).toBeNull();
    expect(overloadFailureNotice('Request timed out', 504)).toBeNull();
  });

  it('结构化 codexErrorInfo 命中时不依赖文案措辞', () => {
    const notice = overloadFailureNotice(
      'The upstream declined this request.',
      undefined,
      'serverOverloaded',
    );
    expect(notice).toContain('模型服务繁忙');
    expect(notice).toContain('在这里重发这条消息');
  });

  it('非过载的结构化 tag 不改写原文', () => {
    expect(overloadFailureNotice('stream gone', undefined, 'responseStreamDisconnected')).toBeNull();
  });
});

describe('terminalErrorText', () => {
  it('attributes action-required to the plugin and selects the IM language before transport heuristics', () => {
    const data = {
      reason: 'acp-action-required', message: 'HTTP 529. Link an organization.',
      actionRequired: { userMessages: { zh: '请关联组织。' } },
    };
    const engine = { name: 'Example Worker' };
    expect(terminalErrorNotice(data, undefined, engine)).toBe('Example Worker：请关联组织。');
    setMainLocale('en');
    expect(terminalErrorNotice(data, undefined, engine)).toBe('Example Worker: HTTP 529. Link an organization.');
  });

  it.each([
    ['zh-CN', '消息未发送。请减少本次发送的图片数量，或缩小图片后重试。'],
    ['en', 'Your message was not sent. Send fewer images at once or reduce their size and try again.'],
  ] as const)('localizes the explicit ACP image budget rejection in %s', (locale, expected) => {
    setMainLocale(locale);
    expect(terminalErrorText({ reason: 'provider-rejected-before-dispatch', message: 'acp-image-prompt-too-large' }))
      .toBe(expected);
  });

  it.each([
    { reason: 'provider-rejected-before-dispatch', message: 'provider-rejected-before-dispatch' },
    { reason: 'acp-agent-exited', message: 'The agent process ended unexpectedly.' },
    { reason: 'acp-agent-exited', message: 'acp-image-prompt-too-large' },
    { reason: 'provider-rejected-before-dispatch', message: 'acp-image-prompt-too-large: other failure' },
    { message: 'acp-image-prompt-too-large' },
    { reason: 'peer-exited', message: 'exit 143' },
  ])('preserves other failures without claiming an image budget rejection: %j', data => {
    expect(terminalErrorText(data)).toBe(data.message);
  });

  it('maps output-limit for user turns, scheduler relay and hook failures', () => {
    expect(terminalErrorText({ reason: 'output-limit', message: 'Pi reached the model output limit.' }))
      .toBe('模型已达到输出长度上限，本轮回复可能不完整。可以发送新消息继续；若反复触发，请降低推理强度或先压缩对话记录。');
    expect(terminalErrorText({ reason: 'output-limit' })).toContain('回复可能不完整');
  });

  it('Codex 容量终态 → 本地化说明(定时转播卡与用户 turn 共用同一映射)', () => {
    const text = terminalErrorText({
      message: 'Selected model is at capacity. Please try a different model.',
    });
    expect(text).toContain('模型服务繁忙');
    expect(text).toContain('在这里重发这条消息');
  });

  it('nested 529 presentation reason is localized across terminal paths without signaling a retry', () => {
    const data = {
      message: 'stream disconnected before completion',
      reason: 'UPSTREAM_OVERLOADED',
    };
    const text = terminalErrorText(data);
    expect(text).toContain('模型服务繁忙');
    expect(text).toContain('在这里重发这条消息');
    expect(text).not.toContain('stream disconnected before completion');
    expect(turnRetryNotice(data)).toBeNull();
  });

  it('只有状态码带 529 时也命中(errorStatus 不能在取文案时被丢掉)', () => {
    expect(terminalErrorText({ message: 'SDK API request failed', errorStatus: 529 })).toContain(
      '模型服务繁忙',
    );
  });

  it('结构化 codexErrorInfo 从 data 里被取出并透传(三条终态路径共用)', () => {
    const text = terminalErrorText({
      message: 'The upstream declined this request.',
      codexErrorInfo: 'serverOverloaded',
    });
    expect(text).toContain('模型服务繁忙');
  });

  it('非过载终态沿用上游原文', () => {
    expect(terminalErrorText({ message: 'process exited with code 1' })).toBe(
      'process exited with code 1',
    );
    expect(terminalErrorText({ message: 'Request timed out', errorStatus: 504 })).toBe(
      'Request timed out',
    );
  });

  it('形状异常时退回 String(data), 与被它取代的 extractErrMessage 逐字一致', () => {
    expect(terminalErrorText('at capacity')).toContain('模型服务繁忙');
    expect(terminalErrorText('boom')).toBe('boom');
    expect(terminalErrorText(null)).toBe('null');
    expect(terminalErrorText({})).toBe('[object Object]');
  });

  it('工具循环终态只输出渠道安全文案, 不泄漏内部分类', () => {
    const text = terminalErrorText({
      message: 'tool_use_loop_detected: missing_required_field',
      reason: 'tool_use_loop_detected',
      toolLoop: { kind: 'contract', count: 3 },
    });

    expect(text).toContain('无效的工具调用');
    expect(text).toContain('3 次失败');
    expect(text).not.toContain('tool_use_loop_detected');
    expect(text).not.toContain('missing_required_field');
  });

  it('缺失或越界的 toolLoop 详情仍回落到通用安全文案', () => {
    const text = terminalErrorText({
      message: 'tool_use_loop_detected: secret_internal_hint',
      reason: 'tool_use_loop_detected',
      toolLoop: { kind: 'secret_internal_kind', count: 999999999 },
    });

    expect(text).toContain('重复调用工具次数过多');
    expect(text).not.toContain('secret_internal_hint');
    expect(text).not.toContain('secret_internal_kind');
  });

  it('Auto 档审阅器不可用 → 渠道侧说明 + 可执行动作', () => {
    const notice = turnRetryNotice({
      message: '[AUTO_REVIEW_UNAVAILABLE] Auto-review could not reach a decision (network or '
        + 'service hiccup), so actions that need review are being handed to you to confirm.',
      isTerminal: false,
    });
    expect(notice).toContain('自动审批暂时无法给出判断');
    expect(notice).toContain('由你确认');
    expect(notice).toContain('完全访问');
    expect(notice).toContain('风险更高');
    expect(notice).not.toContain('默认权限');
    expect(notice).not.toContain('AUTO_REVIEW_UNAVAILABLE');
    expect(notice).not.toContain('Auto-review could not');
  });

  it('个人微信不建议切到完全访问', () => {
    const notice = turnRetryNotice({
      message: '[AUTO_REVIEW_UNAVAILABLE] Auto-review could not reach a decision',
      isTerminal: false,
    }, { channel: 'wechat' });
    expect(notice).toContain('个人微信任务不一定支持「完全访问」');
    expect(notice).toContain('如有待处理的请求');
    expect(notice).toContain('是否允许');
    expect(notice).toContain('直接确认');
    expect(notice).not.toContain('想少被打断');
    expect(notice).not.toContain('默认权限');
  });

  it('确认卡没送到 → 渠道侧说明这次不是用户拒绝', () => {
    const notice = turnRetryNotice({
      message: '[AUTO_REVIEW_CONFIRM_UNDELIVERED] Automatic review was unavailable, and the '
        + 'confirmation request was not completed. This is not a user rejection.',
      isTerminal: false,
    });
    expect(notice).toContain('这次拒绝不是你点的');
    expect(notice).not.toContain('AUTO_REVIEW_CONFIRM_UNDELIVERED');
    expect(notice).not.toContain('not a user rejection');
  });

  it('其它带 bracket code 的非终止 error 仍保持静默', () => {
    expect(turnRetryNotice({
      message: '[REMOTE_LOCAL_ATTACHMENT_UNSUPPORTED] Local attachments are not accessible.',
    })).toBeNull();
  });

  it('message 为 undefined / null 时不得把字面量 "undefined" 给用户看', () => {
    expect(terminalErrorText({ message: undefined })).toBe('[object Object]');
    expect(terminalErrorText({ message: null })).toBe('[object Object]');
    expect(terminalErrorText({ message: 0 })).toBe('0');
    expect(terminalErrorText({ message: 'boom' })).toBe('boom');
  });
});

describe('额度类终态错误', () => {
  const SPEND_CAP =
    'You hit your spend cap set by the owner of your workspace. Ask them to raise it to keep using Codex.';
  const PERSONAL = { surface: 'personal', supportsModelCommand: true } as const;

  it('花费上限: 定位 bot、任务、模型和供应商，只给当前任务的恢复动作', () => {
    const text = terminalErrorText({ message: SPEND_CAP }, { ...PERSONAL, providerLabel: 'OpenAI',
      botLabel: 'Telegram 个人 bot · 测试助手', modelLabel: 'GPT-6 Astra', taskLabel: '我的任务（12345678）' });
    expect(text.startsWith(quotaFailureNoticePrefix())).toBe(true);
    expect(text).toContain('「OpenAI」已达到工作区所有者设置的花费上限');
    expect(text).toContain('Telegram 个人 bot · 测试助手');
    expect(text).toContain('GPT-6 Astra');
    expect(text).toContain('我的任务（12345678）');
    expect(text).toContain('联系工作区管理员');
    expect(text).toContain('/model');
    expect(text).not.toContain('设置 →');
    expect(text).not.toContain(SPEND_CAP);
  });

  it('个人 /model 改当前任务，官方指向 Cindy 当前任务，不指向目录默认', () => {
    const personal = terminalErrorText({ message: SPEND_CAP }, PERSONAL);
    expect(personal).toContain('个人 bot');
    expect(personal).toContain('/model');
    expect(personal).not.toContain('新对话配置');
    expect(personal).not.toContain('工作目录');
    const official = terminalErrorText({ message: SPEND_CAP }, { surface: 'official' });
    expect(official).toContain('官方 bot');
    expect(official).toContain('在 Cindy 里打开这个任务');
    expect(official).not.toContain('/model');
    expect(official).not.toContain('/new');
  });

  it.each([false, undefined])('个人渠道未支持 /model (%s) 时只指向 Cindy 当前任务', (supportsModelCommand) => {
    const text = terminalErrorText({ message: SPEND_CAP }, { surface: 'personal', supportsModelCommand });
    expect(text).toContain('在 Cindy 里打开这个任务');
    expect(text).toContain('更换供应商或模型');
    expect(text).toContain('回到这里重发这条消息');
    expect(text).not.toContain('/model');
    expect(text).not.toContain('新对话配置');
    expect(text).not.toContain('Telegram');
  });

  it.each([
    { message: SPEND_CAP },
    { message: 'Payment Required', errorStatus: 402 },
    { message: 'billing', sdkError: 'billing_error' },
    { message: 'limit', codexErrorInfo: 'usageLimitExceeded' },
  ])('非 IM 调用方未传入口时保持原文，不混入 bot 指引: $message', (data) => {
    expect(terminalErrorText(data)).toBe(data.message);
  });

  it('拿不到供应商名时退回「当前供应商」', () => {
    expect(terminalErrorText({ message: SPEND_CAP }, PERSONAL)).toContain('当前供应商已达到工作区所有者设置的花费上限');
  });

  it('认上游的结构化信号: 402 / billing_error / provider_quota_limit / usageLimitExceeded', () => {
    expect(isQuotaExhaustionFailure({ message: 'Payment Required', errorStatus: 402 })).toBe(true);
    expect(isQuotaExhaustionFailure({ message: 'billing', sdkError: 'billing_error' })).toBe(true);
    expect(isQuotaExhaustionFailure({ message: 'x', reason: 'provider_quota_limit' })).toBe(true);
    expect(terminalErrorText({ message: 'limit', codexErrorInfo: 'usageLimitExceeded' }, PERSONAL)).toContain(
      '账号用量已达上限',
    );
    expect(terminalErrorText({ message: 'insufficient_quota' }, PERSONAL)).toContain('账号余额或配额不足');
  });

  it('普通限流 / 其它错误不算额度耗尽, 沿用原有映射', () => {
    expect(isQuotaExhaustionFailure({ message: 'rate limit exceeded', errorStatus: 429 })).toBe(false);
    expect(isQuotaExhaustionFailure({ message: 'process exited with code 1' })).toBe(false);
    expect(isQuotaExhaustionFailure(null)).toBe(false);
    expect(terminalErrorText({ message: 'process exited with code 1' }, { ...PERSONAL, providerLabel: 'OpenAI' })).toBe(
      'process exited with code 1',
    );
  });

  it('explains a session sign-in mismatch without relaying upstream details', () => {
    const error = { reason: 'claude-session-login-mismatch', sdkError: 'invalid_request', message: 'private-account' };
    expect(terminalErrorText(error, PERSONAL)).toBe('当前登录无法继续这个 Claude Code 任务。请切回创建任务时的账号或 API 密钥，或新建任务。');
  });

  it('按结构化原因向渠道说明本次请求超出预算', () => {
    const message = 'This request exceeds the available budget.';
    const error = { reason: 'request_budget_exceeded', message };
    expect(terminalErrorText(error, PERSONAL)).toBe('本次请求超出可用预算。');
    expect(terminalErrorText(error)).toBe('本次请求超出可用预算。');
    expect(terminalErrorText({ message }, PERSONAL)).toBe(message);
  });

  it('不外发上游原文，显示标签中的敏感信息仍脱敏', () => {
    const text = terminalErrorText({ message: 'insufficient_quota for key sk-abcdefghijklmnop' },
      { ...PERSONAL, taskLabel: 'key sk-abcdefghijklmnop' });
    expect(text).not.toContain('sk-abcdefghijklmnop');
  });

  it('explains plugin-engine usage limits and overload in IM notices', () => {
    const raw = 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h13m2s.';
    const quotaText = terminalErrorText(
      { reason: 'acp-usage-limit', message: raw },
      { ...PERSONAL, providerLabel: 'Antigravity' },
    );
    expect(quotaText.startsWith(quotaFailureNoticePrefix())).toBe(true);
    expect(quotaText).toContain('账号用量已达上限');
    expect(quotaText).not.toContain('余额');
    expect(quotaText).not.toContain('Individual quota reached');
    expect(terminalErrorText({ message: raw }, { ...PERSONAL, providerLabel: 'Antigravity' })).toContain(
      '账号用量已达上限',
    );
    expect(terminalErrorText({ message: 'HTTP 402: Usage limit reached' }, { ...PERSONAL, providerLabel: 'Custom' })).toContain(
      '账号余额或配额不足',
    );

    const overloadText = terminalErrorText(
      { reason: 'acp-overloaded', message: 'Upstream busy' },
      { ...PERSONAL, providerLabel: 'Antigravity' },
    );
    expect(overloadText).toContain('繁忙');
    expect(overloadText).not.toContain('Upstream busy');
  });
});

describe('output-limit usage guidance', () => {
  it('explains reasoning exhaustion and gives recovery actions', () => {
    const text = terminalErrorText({ reason: 'output-limit', outputLimit: { outputTokens: 131072, reasoningTokens: 131064 } });
    expect(text).toContain('131064');
    expect(text).toContain('131072');
    expect(text).toContain('降低推理强度');
    expect(text).toContain('先压缩');
    expect(text).not.toContain('可以发送新消息继续');
  });
  it('keeps ordinary output limits distinct and supports legacy payloads', () => {
    const text = terminalErrorText({ reason: 'output-limit', outputLimit: { outputTokens: 131072, reasoningTokens: 1000 } });
    expect(text).toContain('1000');
    expect(text).toContain('可以发送新消息继续');
    expect(terminalErrorText({ reason: 'output-limit' })).not.toContain('tokens');
  });
});

describe('控制文案跟随界面语言', () => {
  beforeEach(() => setMainLocale('en'));

  it('English UI yields English retry progress with interpolated counts', () => {
    expect(
      overloadRetryNotice({ message: 'Selected model is at capacity. (auto-retry 2/4)' }),
    ).toBe('The model service is busy. Retrying automatically (2/4)…');
    expect(overloadRetryNotice({ message: 'Selected model is at capacity.' }))
      .toBe('The model service is busy. Retrying automatically…');
  });

  it('English quota failure keeps provider, bot and recovery hint in English', () => {
    const text = terminalErrorText(
      { message: 'You hit your spend cap set by the owner of your workspace.' },
      { surface: 'official', providerLabel: 'OpenAI', taskLabel: 'Fix login (12345678)' },
    );
    expect(text.split('\n')).toEqual([
      '⚠️ Provider limit reached: “OpenAI” has reached the spending cap set by the workspace owner, so this session can\'t continue for now.',
      'Source: official bot',
      'Session: Fix login (12345678)',
      'Ask a workspace admin to adjust the spending cap, or switch to another provider.',
      'Open this session in Cindy, switch the provider or model, then come back and resend this message.',
    ]);
    expect(text.startsWith(quotaFailureNoticePrefix())).toBe(true);
  });

  it('switching language takes effect on the next message', () => {
    const data = { message: 'Selected model is at capacity. (auto-retry 1/3)' };
    expect(overloadRetryNotice(data)).toBe('The model service is busy. Retrying automatically (1/3)…');
    setMainLocale('ja');
    expect(overloadRetryNotice(data)).toBe('モデルサービスが混雑しています。自動で再試行しています（1/3）…');
  });
});

it.each(['telegram', 'wechat'])('explains review quota to %s and strips the fallback once', channel => {
  const text = turnRetryNotice({ message: '[AUTO_REVIEW_UNAVAILABLE_QUOTA] PRIVATE_BODY' }, { channel });
  expect(text).toContain('配额已耗尽');
  expect(text).not.toMatch(/PRIVATE_BODY|完全访问/);
  const request = { kind: 'permission' as const, requestId: 'quota', toolName: 'Bash', input: {},
    description: 'Source\nAutomatic review could not finish, so this action needs your confirmation.',
    metadata: { autoReviewUnavailable: true, autoReviewUnavailableReason: 'quota_exhausted' } };
  expect(autoReviewUnavailablePromptLine(request)).toBe(text);
  expect(permissionPromptDescription(request)).toBe('Source');
});

describe('subscriptionAccountErrorNotice (#16251)', () => {
  it.each(['LAZY_CREATE_FAILED', 'REHYDRATE_FAILED'])('keeps Pi pool guidance for an undispatched personal turn (%s)', code => {
    const error = new Error(`${code}: Model 'chatgpt/gpt-6.3-astra' is unavailable in the current Pi catalog.`);
    expect(subscriptionAccountErrorNotice(error)).toContain('请切换模型');
    expect(terminalErrorText({ message: error.message }, { surface: 'personal' })).toBe(subscriptionAccountErrorNotice(error));
  });

  it('points a plugin-managed engine to its own settings and preserves the managed account guidance', () => {
    const err = new Error('LAZY_CREATE_FAILED: The agent needs you to sign in before it can start a session');
    const engine = { name: 'Example Worker' };
    expect(subscriptionAccountErrorNotice(err, engine)).toBe('Example Worker 需要登录。请在插件设置中完成登录后重试。');
    expect(subscriptionAccountErrorNotice(err, {
      ...engine, accounts: { methods: [{ id: 'browser', label: 'Browser', kind: 'browser' }] },
    })).toBe(subscriptionAccountErrorNotice(err));
  });

  it('localizes SUBSCRIPTION_ACCOUNT_LIMITED with future resetAtMs and redacts arbitrary trailing text', () => {
    const resetAtMs = Date.now() + 7_200_000;
    const err = new Error(
      `[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset\nresetAtMs=${resetAtMs}\nsecret=tok-12345`,
    );
    const localized = subscriptionAccountErrorNotice(err);
    expect(localized).toContain('订阅账号用量已达上限');
    expect(localized).toContain('重置');
    expect(localized).not.toContain('SUBSCRIPTION_ACCOUNT_LIMITED');
    expect(localized).not.toContain('tok-12345');
    expect(localized).not.toContain(String(resetAtMs));

    expect(terminalErrorText({ message: err.message }, { surface: 'personal' })).toBe(localized);
    expect(terminalErrorText({ message: err.message })).toBe(err.message);
  });

  it('localizes paused provider-group member error to computer-group guidance without exposing raw code', () => {
    const err = new Error(
      '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The assigned provider group member is paused and no replacement is available',
    );
    const localized = subscriptionAccountErrorNotice(err);
    expect(localized).toContain('电脑组');
    expect(localized).toContain('暂停分配');
    expect(localized).not.toContain('订阅账号');
    expect(localized).not.toContain('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
  });

  it('returns null for ordinary internal errors', () => {
    expect(subscriptionAccountErrorNotice(new Error('ordinary internal error'))).toBeNull();
    expect(subscriptionAccountErrorNotice(null)).toBeNull();
  });
});

it('keeps unrelated providers, status codes and generic 401s out of subscription recovery', () => {
  const data = { errorStatus: 401, message: 'unauthorized_unknown' };
  expect(openAiSubscriptionReconnectNotice(data, 'openai')).toContain('ChatGPT');
  expect(openAiSubscriptionReconnectNotice(data, 'custom-openai')).toBeNull();
  expect(openAiSubscriptionReconnectNotice({ ...data, errorStatus: 403 }, 'openai')).toBeNull();
  expect(openAiSubscriptionReconnectNotice({ ...data, message: 'invalid API key' }, 'openai')).toBeNull();
});

describe('远端电脑与设备互联终态错误本地化', () => {
  it.each(['', 'LAZY_CREATE_FAILED: '])('keeps ACP resume timeout guidance in the same task (%s)', prefix => {
    const error = new Error(`${prefix}[PLUGIN_ENGINE_RESUME_TIMEOUT] ACP session/load did not answer within 60000 ms`);
    expect(terminalErrorText(error, { surface: 'official', supportsNewCommand: true }))
      .toBe('插件引擎未及时响应。请检查网络或 Proxy 设置，然后在此任务中重试。');
  });

  const OFFLINE_RAW =
    '[REMOTE_AGENT_OFFLINE] [DEVICE_OFFLINE] target device offline\nrequestedTarget=2c64537c; channel=maker:remote-agent:v1';

  it('official Feishu offline error names the cached device, suggests Cindy or /new, and strips raw diagnostics', () => {
    expect(isRemoteAgentFailure(OFFLINE_RAW)).toBe(true);
    expect(extractRemoteAgentErrorCode(`LAZY_CREATE_FAILED: ${OFFLINE_RAW}`)).toBe('REMOTE_AGENT_OFFLINE');
    expect(remoteAgentFailureLogReason(OFFLINE_RAW)).toBe('remote_agent_offline');

    const text = terminalErrorText(new Error(OFFLINE_RAW), {
      surface: 'official',
      supportsNewCommand: true,
      deviceLabel: 'Cindy’s Mac mini',
      botLabel: '飞书',
      modelLabel: 'Claude Opus 4.6',
      taskLabel: 'Cindy（285484a6）',
    });
    expect(text).toContain('运行 Agent 的电脑「Cindy’s Mac mini」当前离线');
    expect(text).toContain('来源：飞书 · 模型：Claude Opus 4.6');
    expect(text).toContain('任务：Cindy（285484a6）');
    expect(text).toContain('发 /new 开启新任务');
    expect(text).not.toContain('REMOTE_AGENT_OFFLINE');
    expect(text).not.toContain('requestedTarget=');
    expect(text).not.toContain('maker:remote-agent:v1');

    setMainLocale('en');
    const enText = terminalErrorText(new Error(OFFLINE_RAW), {
      surface: 'official',
      supportsNewCommand: true,
      deviceLabel: 'Cindy’s Mac mini',
      botLabel: 'Feishu',
      modelLabel: 'Claude Opus 4.6',
      taskLabel: 'Cindy (285484a6)',
    });
    expect(enText).toContain('“Cindy’s Mac mini”');
    expect(enText).toContain('send /new to start a new session');
    expect(enText).not.toContain('REMOTE_AGENT_OFFLINE');
  });

  it('tailors recovery hints by surface (personal /model vs official without /new) and covers named access-denied/unresponsive', () => {
    const personal = terminalErrorText(OFFLINE_RAW, {
      surface: 'personal',
      supportsModelCommand: true,
      deviceLabel: 'Mac Studio',
    });
    expect(personal).toContain('「Mac Studio」');
    expect(personal).toContain('/model');
    expect(personal).not.toContain('/new');

    const officialNoNew = terminalErrorText(OFFLINE_RAW, {
      surface: 'official',
      supportsNewCommand: false,
    });
    expect(officialNoNew).toContain('运行 Agent 的电脑当前离线');
    expect(officialNoNew).toContain('在 Cindy 里打开这个任务更换模型');
    expect(officialNoNew).not.toContain('/new');
    expect(officialNoNew).not.toContain('/model');

    const denied = terminalErrorText('[REMOTE_AGENT_ACCESS_DENIED] denied', {
      surface: 'official',
      supportsNewCommand: true,
      deviceLabel: 'Office Mac',
    });
    expect(denied).toContain('未获准远程访问电脑「Office Mac」');

    const unresponsive = terminalErrorText('[REMOTE_AGENT_UNRESPONSIVE] paused', {
      surface: 'official',
      supportsNewCommand: true,
      deviceLabel: 'Office Mac',
    });
    expect(unresponsive).toContain('运行 Agent 的电脑「Office Mac」多次未响应');
  });

  it('localizes share, limit and timeout codes while never exposing raw i18n keys for unknown codes', () => {
    expect(terminalErrorText('[REMOTE_AGENT_SHARE_PAUSED] owner paused')).toContain('对方已暂停对你的分享');
    expect(terminalErrorText('[REMOTE_AGENT_BUSY] [DEVICE_LIMIT] too many')).toContain('远程任务数已达上限');
    expect(remoteAgentFailureLogReason('[REMOTE_AGENT_BUSY] [DEVICE_LIMIT] too many')).toBe('remote_agent_device_limit');

    const timeout = terminalErrorText('[REMOTE_AGENT_TIMEOUT] timed out', {
      surface: 'official',
      supportsNewCommand: true,
      deviceLabel: 'Office Mac',
    });
    expect(timeout).toContain('运行 Agent 的电脑还没回复');
    expect(timeout).not.toContain('/new');

    const unknown = '[REMOTE_AGENT_FUTURE_UNRECOGNIZED] raw detail';
    expect(isRemoteAgentFailure(unknown)).toBe(false);
    expect(remoteAgentFailureLogReason(unknown)).toBeNull();
    expect(terminalErrorText(unknown)).toBe(unknown);
    expect(terminalErrorText(unknown)).not.toContain('chat.remoteError.');
  });

  it.each(['', 'LAZY_CREATE_FAILED: ', 'REHYDRATE_FAILED: '])(
    'routes the provider owner 30-day token limit to its remote-sharing guidance (%s)',
    prefix => {
      const raw = `${prefix}[REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED] This provider account has reached its 30-day token usage limit.`;
      const expected = '此供应商因近 30 天用量上限而暂停远程调用。请在「远程与分享」中查看用量，调高或关闭上限后重新发送。';
      expect(extractRemoteAgentErrorCode(raw)).toBe('REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED');
      expect(isRemoteAgentFailure(raw)).toBe(true);
      expect(terminalErrorText({ message: raw }, {
        surface: 'personal',
        supportsModelCommand: true,
        providerLabel: 'OpenAI',
        botLabel: 'Telegram 个人 bot',
        modelLabel: 'GPT-6 Astra',
        taskLabel: '我的任务（12345678）',
      })).toBe(expected);
      expect(terminalErrorText({ message: raw })).toBe(expected);
      expect(terminalErrorText({ message: 'insufficient_quota' }, { surface: 'personal', supportsModelCommand: true }))
        .toContain('账号余额或配额不足');
    },
  );

  it.each(['', 'LAZY_CREATE_FAILED: ', 'REHYDRATE_FAILED: '])(
    'routes the shared member 30-day token limit to its quota guidance (%s)',
    prefix => {
      const raw = `${prefix}[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED] This shared provider has reached the 30-day token usage limit set by the owner.`;
      const expected = '此分享已达到分享者设置的近 30 天用量上限。可切换其他供应商继续，或联系分享者调整上限。';
      expect(extractRemoteAgentErrorCode(raw)).toBe('REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED');
      expect(isRemoteAgentFailure(raw)).toBe(true);
      expect(remoteAgentFailureLogReason(raw)).toBe('remote_agent_member_token_limit_paused');
      expect(terminalErrorText({ message: raw }, {
        surface: 'personal',
        supportsModelCommand: true,
        providerLabel: 'OpenAI',
        botLabel: 'Telegram 个人 bot',
        modelLabel: 'GPT-6 Astra',
        taskLabel: '我的任务（12345678）',
      })).toContain(expected);
      expect(terminalErrorText({ message: raw })).toBe(expected);
      expect(terminalErrorText({ message: raw })).not.toContain('REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED');
    },
  );

  it.each([{ surface: 'personal' }, { surface: 'official' }, undefined] as const)(
    'explains unreadable ACP media in terminal errors with options %j',
    options => {
      const message =
        'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Unable to process input: the file or media data is empty, corrupted, or malformed.';
      const failure = { reason: 'acp-request-failed', errorStatus: 400, unreadableMedia: true, message };
      const expected = options?.surface === 'personal'
        ? '引擎无法读取对话中的文件或媒体。请在 Cindy 中新建任务。'
        : '引擎无法读取对话中的文件或媒体。请先发送纯文字消息继续。如果仍然失败，请新建任务。';
      expect(terminalErrorText(failure, options)).toBe(expected);
      expect(terminalErrorNotice(message, options)).toBe(expected);
      expect(terminalErrorNotice({ reason: 'turn-failed', message }, options)).toBeNull();
      expect(terminalErrorNotice({
        reason: 'acp-request-failed',
        message: 'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Request contains an invalid argument.',
      }, options)).toBeNull();
    },
  );

  it('localizes Antigravity executor missing-tool-step failures for IM channels', () => {
    const raw =
      'ACP session/prompt failed (-32603): agent executor error: expected tool step at index 250, got CORTEX_STEP_TYPE_UNSPECIFIED';
    const localized = terminalErrorText({ reason: 'acp-request-failed', message: raw });
    expect(localized).toContain('插件引擎内部执行状态异常');
    expect(localized).not.toContain('CORTEX_STEP_TYPE_UNSPECIFIED');
    expect(terminalErrorText({ reason: 'turn-failed', message: raw })).toBe(raw);
  });
});
