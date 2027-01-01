// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import zhCN from '@/i18n/locales/zh-CN/common.json';
import { resolveExternalErrorProviderName } from '@/lib/chatErrorExplain';
import { resolvePiGroupLiveUsageLimitRecovery } from '@/lib/errorTailMessage';
import { UPSTREAM_OVERLOAD_REASON } from '@/utils/overloadError';
import { UPSTREAM_STREAM_INTERRUPTED_REASON } from '@/utils/streamInterruptError';
import type { Message } from '@/lib/ccAgent.types';
import { EMPTY_SESSION_STATE, handleStreamEvent, mapServerMessages } from '@/lib/makerChatStore';

const { providersMock } = vi.hoisted(() => ({
  providersMock: vi.fn<() => Array<{ id: string; name: string; auth: { native?: string } }>>(() => []),
}));
const AGY = 'acp-plugin:_root__cindy-antigravity-acp:agy';


vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn() }),
}));
vi.mock('@/hooks/useCodexRuntimeRoute', () => ({
  useCodexRuntimeRoute: () => ({ authInjection: 'env-key' }),
}));
vi.mock('@/hooks/useCodexSessionExpiredPrompt', () => ({
  isCodexSessionExpiredError: () => false,
  useCodexSessionExpiredPrompt: () => vi.fn(),
}));
vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: providersMock(), refetch: vi.fn() }),
}));
vi.mock('@/hooks/useCodexAuth', () => ({
  useCodexAuth: () => ({ state: { kind: 'disconnected' } }),
  isChatGptConnectionConnected: () => false,
}));

import { ErrorBanner } from '../ErrorBanner';
import { ErrorMessageCard } from '../ErrorMessageCard';
import { ErrorTailErrorBanner } from '../InterruptedTurnBanner';
import { FailedSamplingNotice } from '../FailedSamplingNotice';

async function createZhI18n() {
  const i18n = createInstance();
  await i18n.init({
    lng: 'zh-CN',
    resources: { 'zh-CN': { translation: zhCN } },
    interpolation: { escapeValue: false },
  });
  return i18n;
}

afterEach(() => {
  cleanup();
  providersMock.mockReturnValue([]);
});

describe('resolveExternalErrorProviderName', () => {
  it('names official Anthropic/OpenAI and explicit third-party providers while falling back for Cindy AI and unknown IDs', () => {
    const providers = [
      { id: 'claude-work', name: 'Anthropic · dash@company.com', auth: { native: 'claude' } },
      { id: 'codex-work', name: 'OpenAI · dash@company.com', auth: { native: 'codex' } },
      { id: 'openrouter', name: ' OpenRouter ', auth: {} },
      { id: 'xd', name: 'Cindy AI · 个人版', auth: {} },
      { id: 'cindy-mirror', name: 'Cindy AI', auth: {} },
    ];
    expect(resolveExternalErrorProviderName({ providerId: 'anthropic', providers })).toBe('Anthropic');
    expect(resolveExternalErrorProviderName({ providerId: 'openai', providers })).toBe('OpenAI');
    expect(resolveExternalErrorProviderName({ providerId: 'claude-work', providers })).toBe('Anthropic');
    expect(resolveExternalErrorProviderName({ providerId: 'codex-work', providers })).toBe('OpenAI');
    expect(resolveExternalErrorProviderName({ providerId: 'openrouter', providers })).toBe('OpenRouter');
    expect(resolveExternalErrorProviderName({ providerId: 'xd', providers })).toBeUndefined();
    expect(resolveExternalErrorProviderName({ providerId: 'cindy-mirror', providers })).toBeUndefined();
    expect(resolveExternalErrorProviderName({ providerId: 'unknown-id', providers })).toBeUndefined();
  });
});

describe('ErrorBanner & ErrorMessageCard provider attribution + explain popover', () => {
  it.each([
    { code: 'rate_limit_exceeded', type: 'insufficient_quota' },
    { type: 'rate_limit_error', message: 'Request quota reached for this minute' },
  ])('shows throttling in the live banner and saved card for a structured 429: %j', async (error) => {
    const i18n = await createZhI18n();
    const message = '429: ' + JSON.stringify({ error });
    render(
      <I18nextProvider i18n={i18n}>
        <ErrorBanner error={message} agentKind="pi" errorSourceProviderId="xd" onViewBalance={vi.fn()} onRetry={vi.fn()} />
        <ErrorMessageCard message={message} providerId="openai" />
      </I18nextProvider>,
    );
    expect(screen.getAllByText(i18n.t('providerError.RATE_LIMITED'))).toHaveLength(2);
    expect(screen.queryByRole('button', { name: i18n.t('chat.errorBanner.viewBalance') })).toBeNull();
    expect(screen.queryByTestId('notice-explain-trigger')).toBeNull();
  });

  it.each([
    { code: 402, error: { code: 'rate_limit_exceeded' } },
    { error: { code: '402', type: 'rate_limit_error' } },
    { code: 'budget_exceeded', error: { type: 'rate_limit_error' } },
    { code: 'insufficient_quota', error: { type: 'rate_limit_exceeded' } },
    {
      error: {
        code: 'upstream_error',
        type: 'rate_limit_error',
        message: JSON.stringify({ error: 'ExceededBudget', spend: 12, budget: 10 }),
      },
    },
    {
      error: {
        code: 'upstream_error',
        type: 'rate_limit_error',
        message: JSON.stringify({ error: { code: 'project_spend_limit_exceeded' } }),
      },
    },
    {
      type: 'error',
      error: { type: 'rate_limit_error', message: JSON.stringify({ error: { code: 'budget_exceeded' } }) },
    },
  ])('keeps the gateway balance action and saved quota notice for payment errors: %j', async (response) => {
    const i18n = await createZhI18n();
    const message = JSON.stringify(response);
    const onViewBalance = vi.fn();
    render(
      <I18nextProvider i18n={i18n}>
        <ErrorBanner error={message} agentKind="pi" errorSourceProviderId="xd" onViewBalance={onViewBalance} onRetry={vi.fn()} />
        <ErrorMessageCard message={message} providerId="openai" />
      </I18nextProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.errorBanner.viewBalance') }));
    expect(onViewBalance).toHaveBeenCalledTimes(1);
    expect(screen.getByText(i18n.t('chat.errorBanner.providerQuotaExhaustedWithProvider', { provider: 'OpenAI' }))).toBeTruthy();
    expect(screen.queryByText(i18n.t('providerError.RATE_LIMITED'))).toBeNull();
  });

  it('uses the supplied retry time for throttling in both views without suggesting account recovery', async () => {
    const i18n = await createZhI18n();
    const message = 'HTTP 429: {"error":{"type":"rate_limit_error"}}';
    const resetAtMs = Date.UTC(2030, 5, 1, 10, 30);
    const resetAt = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(resetAtMs);
    render(
      <I18nextProvider i18n={i18n}>
        <ErrorBanner error={message} agentKind="pi" usageLimitRecovery={{ resetAtMs }} onRetry={vi.fn()} />
        <ErrorMessageCard message={message} usageResetAt={resetAtMs} />
      </I18nextProvider>,
    );
    expect(screen.getAllByText(`请求受限 · 可在 ${resetAt} 后重试。`)).toHaveLength(2);
    expect(screen.queryByTestId('notice-explain-trigger')).toBeNull();
  });

  it('uses only the bound Pi model-group retry time in the live banner', async () => {
    const i18n = await createZhI18n();
    const t1 = Date.UTC(2030, 5, 1, 10, 30);
    const t2 = t1 + 30 * 60_000;
    const message = 'OpenAI API error (429): ' + JSON.stringify({ error: { type: 'rate_limit_error',
      message: `Too many requests, not asked again before ${new Date(t2).toISOString()}`,
    } });
    const row = {
      id: 'live-failure', clientId: 'live-failure', sessionId: 'live-session', role: 'error', agentKind: 'pi',
      createdAt: '2030-06-01T10:00:00Z', content: {
        message, usageResetAt: t1, modelGroupRecoveryStop: { stop: 'candidates-exhausted', candidates: [] },
      },
    } as Message;
    const format = (time: number) => `请求受限 · 可在 ${new Intl.DateTimeFormat('zh-CN', {
      dateStyle: 'medium', timeStyle: 'short',
    }).format(time)} 后重试。`;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(t1 - 1);
    try {
      const cached = handleStreamEvent(EMPTY_SESSION_STATE, {
        sessionId: 'live-session', type: 'error', source: 'pi', data: { message, isTerminal: true },
      }).usageLimitRecovery ?? null;
      expect(cached?.resetAtMs).toBe(t2);
      const saved = mapServerMessages([row])[0];
      const view = (bound: typeof saved | undefined) => (
        <I18nextProvider i18n={i18n}>
          <ErrorBanner error={message} agentKind="pi" onRetry={vi.fn()}
            usageLimitRecovery={resolvePiGroupLiveUsageLimitRecovery(bound, cached)} />
        </I18nextProvider>
      );
      const { rerender } = render(view(saved));
      expect(screen.queryAllByText(format(t1))).toHaveLength(1);
      clock.mockReturnValue(t1);
      rerender(view(saved));
      expect(screen.queryAllByText(format(t2))).toHaveLength(0);
      const generic = i18n.t('providerError.RATE_LIMITED');
      expect(screen.queryAllByText(generic)).toHaveLength(1);
      rerender(view(mapServerMessages([row])[0]));
      expect(screen.queryAllByText(generic)).toHaveLength(1);
      clock.mockReturnValue(t1 - 1);
      rerender(view({ ...saved, errorUsageResetAt: undefined }));
      expect(screen.queryAllByText(generic)).toHaveLength(1);
      rerender(view(undefined));
      expect(screen.queryAllByText(format(t2))).toHaveLength(1);
      expect(resolvePiGroupLiveUsageLimitRecovery({ ...saved, persistedAgentKind: 'codex' }, cached)).toBe(cached);
      expect(resolvePiGroupLiveUsageLimitRecovery({ ...saved, errorReason: 'acp-usage-limit' }, cached)).toBe(cached);
      expect(resolvePiGroupLiveUsageLimitRecovery({ ...saved, content: '402: Payment required' }, cached)).toBe(cached);
    } finally {
      clock.mockRestore();
    }
  });

  it('expires the saved Pi model-group retry time on redraw and reopen', async () => {
    const i18n = await createZhI18n();
    const resetAtMs = Date.UTC(2030, 5, 1, 10, 30);
    const message = '429: ' + JSON.stringify({ error: { type: 'rate_limit_error',
      message: `Too many requests; retry in 30 minutes (not asked again before ${new Date(resetAtMs).toISOString()})`,
    } });
    const resetAt = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(resetAtMs);
    const row = {
      id: 'pi-failure', clientId: 'pi-failure', sessionId: 'pi-session', role: 'error', agentKind: 'pi',
      createdAt: '2030-06-01T10:00:00Z', content: {
        message, usageResetAt: resetAtMs, modelGroupRecoveryStop: { stop: 'candidates-exhausted', candidates: [] },
      },
    } as Message;
    const view = (saved: ReturnType<typeof mapServerMessages>[number]) => (
      <I18nextProvider i18n={i18n}>
        <ErrorTailErrorBanner errorText={saved.content} errorCreatedAt={saved.createdAt}
          agentKind="pi" usageResetAt={saved.errorUsageResetAt} modelGroupRecoveryStop={saved.modelGroupRecoveryStop}
          onContinue={vi.fn()} onDismiss={vi.fn()} />
        <ErrorMessageCard message={saved.content} usageResetAt={saved.errorUsageResetAt}
          modelGroupRecoveryStop={saved.modelGroupRecoveryStop} />
      </I18nextProvider>
    );
    const timed = `请求受限 · 可在 ${resetAt} 后重试。`;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(resetAtMs - 1000);
    try {
      const saved = mapServerMessages([row])[0];
      const { rerender, unmount } = render(view(saved));
      expect(screen.queryAllByText(timed)).toHaveLength(2);
      clock.mockReturnValue(resetAtMs - 1);
      rerender(view({ ...saved, errorUsageResetAt: undefined }));
      expect(screen.queryAllByText(i18n.t('providerError.RATE_LIMITED'))).toHaveLength(2);
      rerender(view(saved));
      expect(screen.queryAllByText(timed)).toHaveLength(2);
      clock.mockReturnValue(resetAtMs);
      rerender(view(saved));
      expect(screen.queryAllByText(timed)).toHaveLength(0);
      expect(screen.queryAllByText(i18n.t('providerError.RATE_LIMITED'))).toHaveLength(2);
      unmount();
      render(view(mapServerMessages([row])[0]));
      expect(screen.queryAllByText(i18n.t('providerError.RATE_LIMITED'))).toHaveLength(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('names external provider and opens explain popover for safety refusal, overload, stream interrupt, 5xx, access denied, quota, usage limit, and encrypted content', async () => {
    const i18n = await createZhI18n();
    providersMock.mockReturnValue([
      { id: 'openrouter', name: 'OpenRouter', auth: {} },
    ]);

    const cases: Array<{
      name: string;
      error: string;
      reason?: string;
      agentKind?: 'cc' | 'codex' | 'pi';
      providerId: string;
      expectedHeadline: string;
      expectedTitle: string;
      expectedSummaryPart: string;
    }> = [
      {
        name: 'safety refusal',
        error: 'This request was flagged for possible cybersecurity risk.',
        reason: 'provider-safety-refusal',
        providerId: 'anthropic',
        expectedHeadline: 'Anthropic 的安全策略拦截了本次回复。请调整请求内容，或换其他模型重试',
        expectedTitle: '为什么回复被拦截',
        expectedSummaryPart: 'Anthropic 内置的安全与内容策略',
      },
      {
        name: 'overload',
        error: 'overloaded_error (529)',
        reason: UPSTREAM_OVERLOAD_REASON,
        providerId: 'anthropic',
        expectedHeadline: 'Anthropic 暂时繁忙，当前没有可用容量。可稍后重试，或换一个模型。',
        expectedTitle: '为什么提示服务繁忙',
        expectedSummaryPart: 'Anthropic 当前计算资源紧张',
      },
      {
        name: 'stream interrupted',
        error: 'Response API in-stream error',
        reason: UPSTREAM_STREAM_INTERRUPTED_REASON,
        providerId: 'openrouter',
        expectedHeadline: 'OpenRouter 返回回复时中途中断，请稍后重试。',
        expectedTitle: '为什么输出中途中断',
        expectedSummaryPart: 'OpenRouter 在流式返回结果的过程中意外断开了连接',
      },
      {
        name: 'upstream 5xx',
        error: '550 status code (no body)',
        providerId: 'openrouter',
        expectedHeadline: 'OpenRouter 服务返回异常（HTTP 550），本次回复未完成。',
        expectedTitle: '为什么返回服务异常',
        expectedSummaryPart: 'OpenRouter 服务返回了 HTTP 550 内部错误',
      },
      {
        name: 'model access denied',
        error: '403 user not allowed to access model',
        reason: 'user_model_access_denied',
        providerId: 'anthropic',
        expectedHeadline: '当前 Anthropic 账号无权访问此模型。请切换模型，或确认模型访问权限',
        expectedTitle: '为什么无权访问此模型',
        expectedSummaryPart: 'Anthropic 拒绝了当前账号对该模型的访问请求',
      },
      {
        name: 'external quota exceeded',
        error: 'insufficient_quota',
        providerId: 'openrouter',
        expectedHeadline: 'OpenRouter 账户配额或余额不足，请检查账户状态',
        expectedTitle: '为什么提示配额或余额不足',
        expectedSummaryPart: '你连接的 OpenRouter 账户可用余额或配额已耗尽',
      },
      {
        name: 'usage limit reached',
        error: 'Individual quota reached.',
        providerId: 'anthropic',
        expectedHeadline: 'Anthropic 账号已达到用量上限。请等待用量上限重置，或切换其他模型后再重试。',
        expectedTitle: '为什么达到用量上限',
        expectedSummaryPart: '当前连接的 Anthropic 账号已触发 Anthropic 设定的周期用量窗口上限',
      },
      {
        name: 'encrypted content',
        error: 'invalid_encrypted_content',
        agentKind: 'codex',
        providerId: 'openai',
        expectedHeadline: 'OpenAI 无法读取部分历史内容。可切回原供应商，或在新任务中继续。',
        expectedTitle: '为什么无法读取部分历史内容',
        expectedSummaryPart: 'OpenAI 可能无法读取旧加密片段',
      },
    ];

    for (const c of cases) {
      cleanup();
      render(
        <I18nextProvider i18n={i18n}>
          <ErrorBanner
            error={c.error}
            errorReason={c.reason}
            agentKind={c.agentKind ?? 'cc'}
            providerId={c.providerId}
            errorSourceProviderId={c.providerId}
            onRetry={vi.fn()}
          />
        </I18nextProvider>,
      );
      expect(screen.getByText(c.expectedHeadline), `${c.name} headline`).toBeTruthy();
      fireEvent.click(screen.getByTestId('notice-explain-trigger'));
      const popover = screen.getByTestId('notice-explain-popover');
      expect(popover.textContent, `${c.name} popover title`).toContain(c.expectedTitle);
      expect(popover.textContent, `${c.name} popover summary`).toContain(c.expectedSummaryPart);
    }
  });

  it.each([AGY, undefined])('uses the failed receipt for live and reopened ACP quota notices (%s)', async (failedProvider) => {
    const i18n = await createZhI18n();
    const sessionId = 'quota-after-source-switch';
    const errorInstanceId = 'antigravity-next-turn';
    const usageResetAt = Date.UTC(2030, 0, 2, 12);
    const data = { message: 'Individual quota reached.', reason: 'acp-usage-limit',
      isTerminal: true, providerId: failedProvider, usageResetAt, errorInstanceId };
    const live = handleStreamEvent(EMPTY_SESSION_STATE, { sessionId, type: 'error', data });
    const headline = i18n.t(failedProvider ? 'chat.errorBanner.usageLimitReachedWithResetWithProvider'
      : 'chat.errorBanner.usageLimitReachedWithReset', {
      provider: 'Antigravity',
      resetAt: new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(usageResetAt),
    });
    expect(live.errorSourceProviderId).toBe(failedProvider);
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <ErrorBanner error={live.error!} errorReason={live.errorReason} agentKind="codex" providerId="openai"
          errorSourceProviderId={live.errorSourceProviderId} errorSourceProviderName={failedProvider ? 'Antigravity' : undefined}
          usageLimitRecovery={live.usageLimitRecovery} onRetry={vi.fn()} />
      </I18nextProvider>,
    );
    expect(screen.getByText(headline)).toBeTruthy();
    const [prior, reopened] = mapServerMessages([
      { id: 'earlier', clientId: 'earlier', sessionId, role: 'error', createdAt: '2029-12-31T23:00:00.000Z',
        content: { message: 'insufficient_quota', providerId: 'openai' } },
      { id: 'later', clientId: 'later', sessionId, role: 'error', createdAt: '2030-01-01T00:00:00.000Z',
        content: { ...data, providerId: failedProvider ?? 'openai' } },
    ] as Message[]);
    expect(prior?.errorProviderId).toBe('openai');
    expect(reopened?.errorProviderId).toBe(failedProvider);
    rerender(
      <I18nextProvider i18n={i18n}>
        <ErrorTailErrorBanner errorText={reopened!.content} errorReason={reopened!.errorReason} agentKind="codex" providerId="openai"
          errorSourceProviderId={reopened!.errorProviderId} errorCreatedAt={reopened!.createdAt}
          errorSourceProviderName={failedProvider ? 'Antigravity' : undefined}
          usageResetAt={reopened!.errorUsageResetAt} onContinue={vi.fn()} onDismiss={vi.fn()} />
        <ErrorMessageCard message={prior!.content} providerId={prior!.errorProviderId} />
      </I18nextProvider>,
    );
    expect(screen.getByText(headline)).toBeTruthy();
    expect(screen.getByText('OpenAI 账户配额或余额不足，请检查账户状态')).toBeTruthy();
  });

  it('names the engine on a historical quota error for a host-routed ACP source', async () => {
    const i18n = await createZhI18n();
    const resetAt = Date.UTC(2030, 0, 2, 12);
    render(
      <I18nextProvider i18n={i18n}>
        <ErrorMessageCard message="Individual quota reached." reason="acp-usage-limit"
          providerId={`${AGY}@organization-model-source`} usageResetAt={resetAt}
          providers={[{ id: AGY, name: 'Antigravity' }, { id: 'organization-model-source', name: 'Organization source' }]} />
      </I18nextProvider>,
    );
    expect(screen.getByText(i18n.t('chat.errorBanner.usageLimitReachedWithResetWithProvider', {
      provider: 'Antigravity',
      resetAt: new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(resetAt),
    }))).toBeTruthy();
  });

  it('uses generic model-provider copy when routed via xd (Cindy AI) and omits external quota explanation on xd', async () => {
    const i18n = await createZhI18n();
    render(
      <I18nextProvider i18n={i18n}>
        <ErrorBanner
          error="overloaded_error (529)"
          errorReason={UPSTREAM_OVERLOAD_REASON}
          providerId="xd"
          errorSourceProviderId="xd"
          onRetry={vi.fn()}
        />
      </I18nextProvider>,
    );
    expect(screen.getByText('模型供应商暂时繁忙，当前没有可用容量。可稍后重试，或换一个模型。')).toBeTruthy();
    fireEvent.click(screen.getByTestId('notice-explain-trigger'));
    expect(screen.getByTestId('notice-explain-popover').textContent).toContain('模型供应商当前计算资源紧张');

    cleanup();
    render(
      <I18nextProvider i18n={i18n}>
        <ErrorBanner
          error="insufficient_quota"
          providerId="xd"
          errorSourceProviderId="xd"
          onRetry={vi.fn()}
        />
      </I18nextProvider>,
    );
    expect(screen.queryByTestId('notice-explain-trigger')).toBeNull();
  });

  it('attaches explain popover to persisted ErrorMessageCard and FailedSamplingNotice', async () => {
    const i18n = await createZhI18n();
    providersMock.mockReturnValue([{ id: 'openrouter', name: 'OpenRouter', auth: {} }]);
    render(
      <I18nextProvider i18n={i18n}>
        <ErrorMessageCard
          message="550 status code (no body)"
          providerId="anthropic"
        />
      </I18nextProvider>,
    );
    expect(screen.getByText('Anthropic 服务返回异常（HTTP 550），本次回复未完成。')).toBeTruthy();
    fireEvent.click(screen.getByTestId('notice-explain-trigger'));
    expect(screen.getByTestId('notice-explain-popover').textContent).toContain('HTTP 550');

    cleanup();
    render(
      <I18nextProvider i18n={i18n}>
        <ErrorMessageCard message="550 status code (no body)" providerId="openrouter" providers={providersMock()} />
      </I18nextProvider>,
    );
    expect(screen.getByText('OpenRouter 服务返回异常（HTTP 550），本次回复未完成。')).toBeTruthy();

    cleanup();
    render(
      <I18nextProvider i18n={i18n}>
        <FailedSamplingNotice />
      </I18nextProvider>,
    );
    expect(screen.getByText('此回复未完成，内容仅供参考。')).toBeTruthy();
    fireEvent.click(screen.getByTestId('notice-explain-trigger'));
    expect(screen.getByTestId('notice-explain-popover').textContent).toContain('为什么会显示未完成的回复');
  });
});
