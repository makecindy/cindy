// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';

const { useCodexRuntimeRouteMock, translateMock } = vi.hoisted(() => ({
  useCodexRuntimeRouteMock: vi.fn(),
  translateMock: vi.fn((key: string, _opts?: Record<string, unknown>) => key),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: translateMock, i18n: { exists: () => false, language: 'en' } }),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: async () => true }),
}));

vi.mock('@/hooks/useCodexRuntimeRoute', () => ({
  useCodexRuntimeRoute: useCodexRuntimeRouteMock,
}));

vi.mock('@/hooks/useCodexSessionExpiredPrompt', () => ({
  isCodexSessionExpiredError: () => false,
  useCodexSessionExpiredPrompt: () => vi.fn(),
}));

import { ErrorBanner } from '@/components/chat/ErrorBanner';
import { ErrorMessageCard } from '@/components/chat/ErrorMessageCard';

const QUOTA_ERROR = 'litellm.BadRequestError: insufficient_quota for this key';

beforeEach(() => {
  useCodexRuntimeRouteMock.mockReturnValue({ authInjection: 'env-key' });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ErrorBanner — Cindy AI 余额不足导流', () => {
  const rateLimited = 'OpenAI API error (429): {"error":{"code":"rate_limit_exceeded","message":"budget_exceeded"}}';
  const rejectedBudget = 'HTTP 429: ' + JSON.stringify({ error: { type: 'rate_limit_error', code: 'budget_exceeded' } });

  it.each([undefined, 'turn-failed'])('links a saved Cindy AI quota error to personal billing for reason %s', reason => {
    const onViewBalance = vi.fn();
    render(createElement(ErrorMessageCard, { message: rejectedBudget, providerId: 'xd', reason, onViewBalance, onRetry: vi.fn() }));
    expect(screen.getByText('chat.errorBanner.gatewayQuotaExhausted')).toBeTruthy();
    expect(screen.queryByText(rejectedBudget)).toBeNull();
    expect(screen.queryByTitle('chat.errorBanner.retryTitle')).toBeNull();
    fireEvent.click(screen.getByTitle('chat.errorBanner.viewBalanceTitle'));
    expect(onViewBalance).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(rejectedBudget)).toBeTruthy();
  });

  it('keeps the specific request budget reason and links only the saved Cindy AI source', () => {
    const props = { message: 'This request exceeds the available budget.', reason: 'request_budget_exceeded', onViewBalance: vi.fn() };
    const { rerender } = render(createElement(ErrorMessageCard, { ...props, providerId: 'xd' }));
    expect(screen.getByText('chat.errorBanner.requestBudgetExceeded')).toBeTruthy();
    fireEvent.click(screen.getByTitle('chat.errorBanner.viewBalanceTitle'));
    expect(props.onViewBalance).toHaveBeenCalledOnce();
    rerender(createElement(ErrorMessageCard, { ...props, providerId: 'custom' }));
    expect(screen.getByText('chat.errorBanner.requestBudgetExceeded')).toBeTruthy();
    expect(screen.queryByTitle('chat.errorBanner.viewBalanceTitle')).toBeNull();
  });

  it.each([
    ['xd', false, 'providerError.QUOTA_EXCEEDED'],
    [undefined, true, 'providerError.QUOTA_EXCEEDED'],
    ['anthropic', true, 'chat.errorBanner.providerQuotaExhaustedWithProvider'],
  ] as const)('keeps saved quota guidance without a wallet action for source %s and billing access %s', (providerId, billing, key) => {
    render(createElement(ErrorMessageCard, { message: rejectedBudget, providerId, onViewBalance: billing ? vi.fn() : undefined }));
    expect(screen.getByText(key)).toBeTruthy();
    expect(screen.queryByTitle('chat.errorBanner.viewBalanceTitle')).toBeNull();
  });

  it.each([
    rateLimited,
    '[REMOTE_AGENT_MEMBER_BUDGET_PAUSED] insufficient_quota',
    '[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED] insufficient_quota',
    '[REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED] insufficient_quota',
    '[REMOTE_AGENT_GROUP_USAGE_LIMIT] insufficient_quota',
  ])('does not attach a billing action to a saved throttle or shared limit: %s', message => {
    render(createElement(ErrorMessageCard, { message, providerId: 'xd', onViewBalance: vi.fn() }));
    expect(screen.queryByText('chat.errorBanner.gatewayQuotaExhausted')).toBeNull();
    expect(screen.queryByTitle('chat.errorBanner.viewBalanceTitle')).toBeNull();
  });

  it.each([
    ['custom', undefined],
    ['custom', 'share:provider'],
    ['xd', undefined],
  ])('shows a final rate limit without a billing action for source %s on %s', (source, agentDeviceId) => {
    const props = { error: rateLimited, providerId: 'xd', errorSourceProviderId: source,
      agentDeviceId, onRetry: vi.fn(), onViewBalance: vi.fn() };
    const { rerender } = render(createElement(ErrorBanner, props));
    expect(screen.getByText('providerError.RATE_LIMITED')).toBeTruthy();
    expect(screen.queryByTitle('chat.errorBanner.viewBalanceTitle')).toBeNull();
    expect(screen.queryByText('budget_exceeded')).toBeNull();
    const resetAtMs = Date.UTC(2030, 5, 1, 10, 30);
    const resetAt = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(resetAtMs);
    rerender(createElement(ErrorBanner, { ...props, usageLimitRecovery: { resetAtMs } }));
    expect(screen.getByText('settings.auxiliaryModels.http.429 · chat.subscriptionAccountError.poolRetryUntil')).toBeTruthy();
    expect(translateMock).toHaveBeenCalledWith('chat.subscriptionAccountError.poolRetryUntil', { resetAt });
    expect(screen.queryByTitle('chat.errorBanner.viewBalanceTitle')).toBeNull();
    expect(screen.queryByText('budget_exceeded')).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(rateLimited)).toBeTruthy();
  });

  it('keeps a saved limit out of both billing and active retry guidance on reload', async () => {
    const { ErrorTailErrorBanner } = await import('@/components/chat/InterruptedTurnBanner');
    const error = `${rateLimited} (rate-limit-retry 1/2)`;
    const { unmount } = render(createElement(ErrorTailErrorBanner, {
      errorText: error, errorReason: 'terminal-rate-limit-retry', agentKind: 'cc',
      providerId: 'custom', errorSourceProviderId: 'custom', onContinue: vi.fn(), onDismiss: vi.fn(),
    }));
    expect(screen.getByText('providerError.RATE_LIMITED')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
    unmount();
    render(createElement(ErrorMessageCard, { message: error, reason: 'turn-failed', providerId: 'custom', providerName: 'Test API' }));
    expect(screen.getByText('providerError.RATE_LIMITED')).toBeTruthy();
    expect(screen.queryByText('budget_exceeded')).toBeNull();
    expect(screen.queryByText('chat.errorBanner.providerQuotaExhaustedWithProvider')).toBeNull();
  });

  it('keeps explicit safety guidance ahead of conflicting provider fields', () => {
    render(createElement(ErrorBanner, { error: rateLimited, errorReason: 'provider-safety-refusal', onRetry: vi.fn() }));
    expect(screen.getByText('chat.errorBanner.providerSafetyRefusal')).toBeTruthy();
    expect(screen.queryByText('providerError.RATE_LIMITED')).toBeNull();
  });

  it('shows that the request exceeds the available budget without offering an immediate retry', () => {
    render(createElement(ErrorBanner, {
      error: 'This request exceeds the available budget.',
      errorReason: 'request_budget_exceeded',
      agentKind: 'codex',
      providerId: 'custom-litellm',
      onRetry: vi.fn(),
      retryText: 'original input',
    }));
    expect(screen.getByText('chat.errorBanner.requestBudgetExceeded')).toBeTruthy();
    expect(screen.queryByTitle('chat.errorBanner.retryTitle')).toBeNull();
  });

  it.each(['cc', 'codex', 'pi'] as const)('explains the reported LiteLLM balance error for %s without a Cindy billing action', agentKind => {
    const error = '402: {"message":"litellm.BadRequestError: OpenAIException - Insufficient Balance", "type":"insufficient_balance_error","code":"402"}';
    const onRetry = vi.fn();
    render(createElement(ErrorBanner, { error, agentKind, providerId: 'custom-litellm',
      errorSourceProviderId: 'custom-litellm', onViewBalance: vi.fn(), onRetry, retryText: 'original input' }));
    expect(screen.getByText('providerError.QUOTA_EXCEEDED')).toBeTruthy();
    expect(screen.queryByTitle('chat.errorBanner.viewBalanceTitle')).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(error)).toBeTruthy();
    fireEvent.click(screen.getByTitle('chat.errorBanner.retryTitle'));
    expect(onRetry).toHaveBeenCalledOnce();
  });
  it('来源是 xd 且计费面可见时换文案并给「查看余额」出口', () => {
    const onViewBalance = vi.fn();

    render(
      createElement(ErrorBanner, {
        error: QUOTA_ERROR,
        onRetry: vi.fn(),
        agentKind: 'cc',
        providerId: 'xd',
        errorSourceProviderId: 'xd',
        onViewBalance,
      }),
    );

    expect(screen.getByText('chat.errorBanner.gatewayQuotaExhausted')).toBeTruthy();
    expect(screen.queryByText(QUOTA_ERROR)).toBeNull();
    const viewBalanceButton = screen.getByTitle('chat.errorBanner.viewBalanceTitle');
    expect(viewBalanceButton.getAttribute('data-split-pane-route-action')).toBe('');
    fireEvent.click(viewBalanceButton);
    expect(onViewBalance).toHaveBeenCalledOnce();
  });

  it('recognizes the reported structured error type without its English message', () => {
    render(createElement(ErrorBanner, { error: '{"type":"insufficient_balance_error"}',
      providerId: 'custom', errorSourceProviderId: 'custom', onRetry: vi.fn() }));
    expect(screen.getByText('providerError.QUOTA_EXCEEDED')).toBeTruthy();
  });

  it.each([
    '[REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED] This provider account has reached its 30-day token usage limit.',
    '[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED] This shared provider has reached the 30-day token usage limit set by the owner.',
    '[REMOTE_AGENT_GROUP_USAGE_LIMIT] usage_limit_reached: the available accounts for this model have reached their usage limit',
  ])('共享的远端用量上限不挂 Cindy AI 余额入口: %s', error => {
    render(
      createElement(ErrorBanner, {
        error,
        onRetry: vi.fn(),
        retryText: 'original input',
        agentKind: 'cc',
        providerId: 'xd',
        errorSourceProviderId: 'xd',
        onViewBalance: vi.fn(),
      }),
    );

    expect(screen.queryByText('chat.errorBanner.gatewayQuotaExhausted')).toBeNull();
    expect(screen.queryByTitle('chat.errorBanner.viewBalanceTitle')).toBeNull();
  });

  it('供应电脑的 30 天用量上限不给「查看余额」，也不给重试', () => {
    render(
      createElement(ErrorBanner, {
        error: '[REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED] This provider account has reached its 30-day token usage limit.',
        onRetry: vi.fn(),
        retryText: 'original input',
        agentKind: 'cc',
        providerId: 'xd',
        errorSourceProviderId: 'xd',
        onViewBalance: vi.fn(),
      }),
    );

    expect(screen.queryByTitle('chat.errorBanner.viewBalanceTitle')).toBeNull();
    expect(screen.queryByTitle('chat.errorBanner.retryTitle')).toBeNull();
  });

  it('余额不足不隐藏 Retry —— 充值后原样重试就该成功', () => {
    const onRetry = vi.fn();

    render(
      createElement(ErrorBanner, {
        error: QUOTA_ERROR,
        retryText: 'retry-token',
        onRetry,
        agentKind: 'cc',
        providerId: 'xd',
        errorSourceProviderId: 'xd',
        onViewBalance: vi.fn(),
      }),
    );

    fireEvent.click(screen.getByTitle('chat.errorBanner.retryTitle'));
    expect(onRetry).toHaveBeenCalledWith('retry-token');
  });

  it('可识别的外部供应商点名该供应商，不加 Cindy 余额按钮', () => {
    render(
      createElement(ErrorBanner, {
        error: QUOTA_ERROR,
        onRetry: vi.fn(),
        agentKind: 'cc',
        providerId: 'anthropic',
        errorSourceProviderId: 'anthropic',
        onViewBalance: vi.fn(),
      }),
    );

    expect(screen.getByText('chat.errorBanner.providerQuotaExhaustedWithProvider')).toBeTruthy();
    expect(screen.queryByText(QUOTA_ERROR)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(QUOTA_ERROR)).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.gatewayQuotaExhausted')).toBeNull();
    expect(screen.queryByTitle('chat.errorBanner.viewBalanceTitle')).toBeNull();
  });

  it('错误来源不明时提示额度不足，但不提供 Cindy 充值入口', () => {
    render(
      createElement(ErrorBanner, {
        error: QUOTA_ERROR,
        onRetry: vi.fn(),
        agentKind: 'cc',
        providerId: 'xd',
        onViewBalance: vi.fn(),
      }),
    );

    expect(screen.getByText('providerError.QUOTA_EXCEEDED')).toBeTruthy();
    expect(screen.queryByText(QUOTA_ERROR)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(QUOTA_ERROR)).toBeTruthy();
    expect(screen.queryByTitle('chat.errorBanner.viewBalanceTitle')).toBeNull();
  });

  it('计费面对当前账号不可见（org / local，父组件不传回调）时不给点不出结果的按钮', () => {
    render(
      createElement(ErrorBanner, {
        error: QUOTA_ERROR,
        onRetry: vi.fn(),
        agentKind: 'cc',
        providerId: 'xd',
        errorSourceProviderId: 'xd',
      }),
    );

    expect(screen.getByText('providerError.QUOTA_EXCEEDED')).toBeTruthy();
    expect(screen.queryByText(QUOTA_ERROR)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(QUOTA_ERROR)).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.gatewayQuotaExhausted')).toBeNull();
    expect(screen.queryByTitle('chat.errorBanner.viewBalanceTitle')).toBeNull();
  });

  it('非余额类错误不被这条分支吃掉', () => {
    render(
      createElement(ErrorBanner, {
        error: 'Selected model is at capacity. Please try a different model.',
        onRetry: vi.fn(),
        agentKind: 'cc',
        providerId: 'xd',
        errorSourceProviderId: 'xd',
        onViewBalance: vi.fn(),
      }),
    );

    expect(screen.queryByText('chat.errorBanner.gatewayQuotaExhausted')).toBeNull();
    expect(screen.queryByTitle('chat.errorBanner.viewBalanceTitle')).toBeNull();
  });

  it.each(['429 Too Many Requests: rate limit exceeded', '401 invalid API key', 'ECONNREFUSED',
    'Selected model is at capacity', 'error at line 402'])('does not classify %s as quota exhaustion', error => {
    render(createElement(ErrorBanner, { error, providerId: 'custom', errorSourceProviderId: 'custom', onRetry: vi.fn() }));
    expect(screen.queryByText('providerError.QUOTA_EXCEEDED')).toBeNull();
    expect(screen.queryByTitle('chat.errorBanner.viewBalanceTitle')).toBeNull();
  });

  it('shows the provider quota summary and original detail in a persisted error', async () => {
    const { ErrorTailErrorBanner } = await import('@/components/chat/InterruptedTurnBanner');
    render(createElement(ErrorTailErrorBanner, { errorText: QUOTA_ERROR,
      onContinue: vi.fn(), onDismiss: vi.fn(), agentKind: 'cc',
      providerId: 'custom', errorSourceProviderId: 'custom', onViewBalance: vi.fn() }));
    expect(screen.getByText('providerError.QUOTA_EXCEEDED')).toBeTruthy();
    expect(screen.queryByTitle('chat.errorBanner.viewBalanceTitle')).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(QUOTA_ERROR)).toBeTruthy();
  });

  it('持久化错误行(ErrorTailErrorBanner)同样透传「查看余额」—— 重载后恢复的历史余额错误不退化', async () => {
    const { ErrorTailErrorBanner } = await import('@/components/chat/InterruptedTurnBanner');
    const onViewBalance = vi.fn();

    render(
      createElement(ErrorTailErrorBanner, {
        errorText: QUOTA_ERROR,
        onContinue: vi.fn(),
        onDismiss: vi.fn(),
        agentKind: 'cc',
        providerId: 'xd',
        errorSourceProviderId: 'xd',
        onViewBalance,
      }),
    );

    expect(screen.getByText('chat.errorBanner.gatewayQuotaExhausted')).toBeTruthy();
    fireEvent.click(screen.getByTitle('chat.errorBanner.viewBalanceTitle'));
    expect(onViewBalance).toHaveBeenCalledTimes(1);
  });

  it('报错后切换 provider:来源快照是 xd、会话已切到 openai → 充值入口不丢', () => {
    const onViewBalance = vi.fn();
    render(
      createElement(ErrorBanner, {
        error: QUOTA_ERROR,
        onRetry: vi.fn(),
        agentKind: 'cc',
        providerId: 'openai',
        errorSourceProviderId: 'xd',
        onViewBalance,
      }),
    );

    expect(screen.getByText('chat.errorBanner.gatewayQuotaExhausted')).toBeTruthy();
    fireEvent.click(screen.getByTitle('chat.errorBanner.viewBalanceTitle'));
    expect(onViewBalance).toHaveBeenCalledOnce();
  });

  it('报错后切换 provider:来源快照是 openai、会话切到 xd → 不误挂 Cindy AI 充值入口', () => {
    render(
      createElement(ErrorBanner, {
        error: QUOTA_ERROR,
        onRetry: vi.fn(),
        agentKind: 'cc',
        providerId: 'xd',
        errorSourceProviderId: 'openai',
        onViewBalance: vi.fn(),
      }),
    );

    expect(screen.getByText('chat.errorBanner.providerQuotaExhaustedWithProvider')).toBeTruthy();
    expect(screen.queryByText(QUOTA_ERROR)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(QUOTA_ERROR)).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.gatewayQuotaExhausted')).toBeNull();
    expect(screen.queryByTitle('chat.errorBanner.viewBalanceTitle')).toBeNull();
  });

  it('shows periodic usage-limit copy instead of balance quota exhaustion for plugin-engine quota errors', async () => {
    const raw =
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h13m2s.';
    const resetAtMs = Date.now() + 2 * 3600 * 1000;
    const { rerender } = render(
      createElement(ErrorBanner, {
        error: raw,
        errorReason: 'acp-usage-limit',
        agentKind: 'acp',
        usageLimitRecovery: { resetAtMs, isAccountUsageLimit: true },
        onRetry: vi.fn(),
      }),
    );
    expect(screen.getByText('chat.errorBanner.usageLimitReachedWithReset')).toBeTruthy();
    expect(screen.queryByText('providerError.QUOTA_EXCEEDED')).toBeNull();
    expect(screen.queryByText('chat.errorBanner.replyFailed')).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(raw)).toBeTruthy();

    rerender(
      createElement(ErrorBanner, {
        error: 'The plugin engine account has reached its usage limit.',
        errorReason: 'acp-usage-limit',
        agentKind: 'acp',
        onRetry: vi.fn(),
      }),
    );
    expect(screen.getByText('chat.errorBanner.usageLimitReachedNoReset')).toBeTruthy();
    expect(screen.queryByText('providerError.QUOTA_EXCEEDED')).toBeNull();

    cleanup();
    const { ErrorTailErrorBanner } = await import('@/components/chat/InterruptedTurnBanner');
    render(
      createElement(ErrorTailErrorBanner, {
        errorText: raw,
        errorReason: 'acp-usage-limit',
        agentKind: 'acp',
        onContinue: vi.fn(),
        onDismiss: vi.fn(),
      }),
    );
    expect(screen.getByText('chat.errorBanner.usageLimitReachedWithReset')).toBeTruthy();
    expect(screen.queryByText('providerError.QUOTA_EXCEEDED')).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(raw)).toBeTruthy();
  });

  it('keeps HTTP 402 payment errors on QUOTA_EXCEEDED and anchors persisted relative reset times to errorCreatedAt', async () => {
    render(
      createElement(ErrorBanner, {
        error: 'HTTP 402: Usage limit reached',
        providerId: 'custom',
        errorSourceProviderId: 'custom',
        onRetry: vi.fn(),
      }),
    );
    expect(screen.getByText('providerError.QUOTA_EXCEEDED')).toBeTruthy();
    expect(screen.queryByText('chat.errorBanner.usageLimitReachedNoReset')).toBeNull();
    expect(screen.queryByText('chat.errorBanner.usageLimitReachedWithReset')).toBeNull();

    cleanup();
    const { ErrorTailErrorBanner } = await import('@/components/chat/InterruptedTurnBanner');
    const createdAtIso = '2026-11-27T10:00:00.000Z';
    const expectedResetMs = Date.parse(createdAtIso) + ((2 * 60 + 13) * 60 + 2) * 1000;
    const expectedFormatted = new Intl.DateTimeFormat('en', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(expectedResetMs));
    const raw =
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h13m2s.';

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-27T11:00:00.000Z'));
      translateMock.mockClear();
      render(
        createElement(ErrorTailErrorBanner, {
          errorText: raw,
          errorReason: 'acp-usage-limit',
          errorCreatedAt: createdAtIso,
          agentKind: 'acp',
          onContinue: vi.fn(),
          onDismiss: vi.fn(),
        }),
      );
      expect(translateMock).toHaveBeenCalledWith('chat.errorBanner.usageLimitReachedWithReset', {
        resetAt: expectedFormatted,
      });

      cleanup();
      vi.setSystemTime(new Date('2026-11-27T11:30:00.000Z'));
      translateMock.mockClear();
      render(
        createElement(ErrorTailErrorBanner, {
          errorText: raw,
          errorReason: 'acp-usage-limit',
          errorCreatedAt: createdAtIso,
          agentKind: 'acp',
          onContinue: vi.fn(),
          onDismiss: vi.fn(),
        }),
      );
      expect(translateMock).toHaveBeenCalledWith('chat.errorBanner.usageLimitReachedWithReset', {
        resetAt: expectedFormatted,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
