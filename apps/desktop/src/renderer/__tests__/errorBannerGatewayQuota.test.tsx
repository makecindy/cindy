// @vitest-environment jsdom

/**
 * ErrorBanner — Cindy AI 网关余额耗尽的导流不变量：
 *   1. 来源确定是 xd 且计费面可见（父组件传了 onViewBalance）→ 文案换成「余额不足，
 *      请充值后继续」并给出右端内联「查看余额」。
 *   2. 来源是其它供应商 → 使用供应商余额提示，不加 Cindy 余额按钮。
 *   3. 来源是 xd 但计费面不可见（org / local，父组件不传回调）→ 同样提示额度不足、不加余额按钮。
 *   4. 非余额类错误不被这条分支吃掉。
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';

const { useCodexRuntimeRouteMock, translateMock } = vi.hoisted(() => ({
  useCodexRuntimeRouteMock: vi.fn(),
  translateMock: vi.fn((key: string, _opts?: Record<string, unknown>) => key),
}));

vi.mock('react-i18next', () => ({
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

const QUOTA_ERROR = 'litellm.BadRequestError: insufficient_quota for this key';

beforeEach(() => {
  useCodexRuntimeRouteMock.mockReturnValue({ authInjection: 'env-key' });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ErrorBanner — Cindy AI 余额不足导流', () => {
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
  // #7180's reported LiteLLM/BigModel resource-package error is upstream quota,
  // not proof of the user's Cindy balance. Exercise the real banner; unit tier,
  // no account/network access. Existing cases only cover generic quota text.
  it.each([true, false])(
    'does not offer Cindy recharge for upstream resource exhaustion (billing visible: %s)',
    (billingVisible) => {
      const error =
        '429 throttling_error provider_rate_limited: The upstream provider rate limit was exceeded. 余额不足或无可用资源包,请充值。';
      const onRetry = vi.fn();
      render(
        createElement(ErrorBanner, {
          error,
          retryText: 'retry-token',
          onRetry,
          agentKind: 'pi',
          errorSourceProviderId: 'xd',
          onViewBalance: billingVisible ? vi.fn() : undefined,
        }),
      );
      expect(screen.getByText('chat.errorBanner.gatewayUpstreamQuotaExhausted')).toBeTruthy();
      expect(screen.queryByText('chat.errorBanner.gatewayQuotaExhausted')).toBeNull();
      expect(screen.queryByTitle('chat.errorBanner.viewBalanceTitle')).toBeNull();
      fireEvent.click(screen.getByTitle('chat.errorBanner.retryTitle'));
      expect(onRetry).toHaveBeenCalledWith('retry-token');
      fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
      expect(screen.getByText(error)).toBeTruthy();
    },
  );

  it.each([undefined, 'anthropic'])(
    'does not infer upstream gateway ownership from the current provider (%s)',
    (errorSourceProviderId) => {
      render(
        createElement(ErrorBanner, {
          error: '余额不足或无可用资源包,请充值。',
          onRetry: vi.fn(),
          providerId: 'xd',
          errorSourceProviderId,
          onViewBalance: vi.fn(),
        }),
      );
      expect(screen.getByText('providerError.QUOTA_EXCEEDED')).toBeTruthy();
      expect(screen.queryByText('chat.errorBanner.gatewayUpstreamQuotaExhausted')).toBeNull();
      expect(screen.queryByTitle('chat.errorBanner.viewBalanceTitle')).toBeNull();
    },
  );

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
        // 会话当前 provider 是 xd,但这条错误的来源快照缺失(老数据):fail-closed。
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
        // 会话当前 provider 已经切走,但错误发生在 xd 上 —— 分类跟来源走。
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

  // Plugin-engine periodic quota errors must show usage-limit guidance (not balance QUOTA_EXCEEDED or replyFailed)
  // in both live ErrorBanner and persisted ErrorTailErrorBanner, with the raw upstream message expandable.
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

  // Explicit HTTP 402 / billing errors must remain on providerError.QUOTA_EXCEEDED even when the message also says "Usage limit reached",
  // and persisted ErrorTailErrorBanner relative countdowns must anchor to errorCreatedAt instead of drifting with Date.now().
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
