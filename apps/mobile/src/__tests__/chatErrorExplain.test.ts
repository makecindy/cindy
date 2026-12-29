import { beforeAll, describe, expect, it } from 'vitest';
import { CLAUDE_REFUSAL_FALLBACK_UNAVAILABLE_MESSAGE } from '@cindy/maker-shared/error-redaction';
import { i18n } from '@/i18n';
import { isTransientRetryableAgentError, localizeAgentError } from '@/session/agentErrorI18n';
import {
  buildMobileChatErrorExplain,
  isMobileNetworkError,
  isMobileOverloadError,
  isMobileQuotaExhaustedError,
  resolveMobileErrorExplain,
  resolveMobileExternalProviderName,
} from '@/session/chatErrorExplain';

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

describe('mobile chatErrorExplain & provider attribution', () => {
  it('shows the mobile language variant with the plugin name instead of interpreting HTTP status in the text', () => {
    expect(localizeAgentError('acp-action-required', null, 'HTTP 529. Contact your administrator.', undefined, undefined, {
      pluginEngineName: 'Example Worker',
      actionRequired: { userMessages: { zh: '请联系管理员关联组织。' }, action: 'open-plugin-settings' },
    })).toBe('Example Worker：请联系管理员关联组织。');
  });

  it('does not attach heuristic error explanations for plugin action-required messages', () => {
    const t = i18n.t.bind(i18n);
    for (const message of [
      'HTTP 529 overloaded_error. Open plugin settings to link this workspace.',
      '550 status code (no body). Check proxy settings in the plugin.',
      'insufficient_quota: link your organization billing in plugin settings.',
      'Response API in-stream error. Re-authenticate in plugin settings.',
      'invalid_encrypted_content. Reset plugin workspace state.',
      'Usage limit reached for this workspace. Contact your admin.',
    ]) {
      expect(resolveMobileErrorExplain({
        message,
        reason: 'acp-action-required',
        providerId: 'acp-plugin:example:droid',
        hasUsageLimitWait: true,
      }, t)).toBeNull();
    }
  });

  it('keeps acp-policy-refusal message direct without heuristic error explanations', () => {
    const t = i18n.t.bind(i18n);
    expect(localizeAgentError('acp-policy-refusal', null, 'Shared guest turn declined.')).toBe('Shared guest turn declined.');
    expect(localizeAgentError('acp-policy-refusal', null, '')).toBe('引擎根据其访问策略拒绝了本轮请求。');
    expect(resolveMobileErrorExplain({
      message: 'HTTP 529 overloaded_error. Policy blocked.',
      reason: 'acp-policy-refusal',
      providerId: 'acp-plugin:example:droid',
      hasUsageLimitWait: true,
    }, t)).toBeNull();
  });

  it('resolves external provider names while keeping Cindy AI (xd) generic', () => {
    expect(resolveMobileExternalProviderName({ providerId: 'anthropic' })).toBe('Anthropic');
    expect(resolveMobileExternalProviderName({ providerId: 'openai' })).toBe('OpenAI');
    expect(resolveMobileExternalProviderName({ providerId: 'xd', providerName: 'Cindy AI' })).toBeUndefined();
    expect(resolveMobileExternalProviderName({ providerId: 'custom', providerName: ' OpenRouter ' })).toBe('OpenRouter');
    expect(resolveMobileExternalProviderName({ providerId: 'custom', providerName: 'Cindy AI · 个人版' })).toBeUndefined();
    expect(resolveMobileExternalProviderName({ providerId: 'custom' })).toBeUndefined();
  });

  it('recognizes balance exhaustion shared with desktop without treating unrelated numbers as HTTP 402', () => {
    for (const message of ['insufficient funds', 'quota exhausted for this key', '账户余额不足，请充值', 'HTTP 402 Payment Required']) {
      expect(isMobileQuotaExhaustedError(message)).toBe(true);
      expect(resolveMobileErrorExplain({ message, providerId: 'custom', providerName: 'OpenRouter' }, i18n.t.bind(i18n)))
        .toMatchObject({ title: '为什么提示配额或余额不足' });
    }
    expect(isMobileQuotaExhaustedError('processed 402 rows')).toBe(false);
  });

  it('explains both the original refusal and the unavailable Claude Code fallback', () => {
    expect(localizeAgentError('provider-safety-refusal', null, CLAUDE_REFUSAL_FALLBACK_UNAVAILABLE_MESSAGE))
      .toBe('安全策略拦截了原模型的回复。Claude Code 自动重试时，供应商无法提供备用模型。');
  });

  it('builds localized summaries and explanations across all 7 external/model error categories and failedSamplingAttempt', () => {
    const t = i18n.t.bind(i18n);

    expect(localizeAgentError('provider-safety-refusal', null, 'blocked', undefined, undefined, { providerId: 'anthropic' }))
      .toContain('Anthropic 的安全策略拦截了本次回复');
    expect(resolveMobileErrorExplain({ message: 'blocked', reason: 'provider-safety-refusal', providerId: 'anthropic' }, t))
      .toMatchObject({ title: '为什么回复被拦截', summary: expect.stringContaining('Anthropic') });

    expect(localizeAgentError('upstream-overload', null, '529 overloaded_error', undefined, undefined, { providerId: 'xd' }))
      .toContain('模型供应商暂时繁忙');
    expect(resolveMobileErrorExplain({ message: '529 overloaded_error', reason: 'upstream-overload', providerId: 'xd' }, t))
      .toMatchObject({ title: '为什么提示服务繁忙', summary: expect.stringContaining('模型供应商当前计算资源紧张') });

    expect(localizeAgentError('upstream-server-error', null, 'The upstream model service returned a server error.', undefined, undefined, { providerId: 'openai' }))
      .toBe(i18n.t('session.tail.upstreamServerErrorWithProvider', { provider: 'OpenAI' }));

    expect(localizeAgentError('upstream-stream-interrupted', null, 'Response API in-stream error', undefined, undefined, { providerId: 'openai' }))
      .toContain('OpenAI 返回回复时中途中断');
    expect(resolveMobileErrorExplain({ message: 'Response API in-stream error', providerId: 'openai' }, t))
      .toMatchObject({ title: '为什么输出中途中断', summary: expect.stringContaining('OpenAI') });

    expect(localizeAgentError(null, null, '550 status code (no body)', undefined, undefined, { providerId: 'custom', providerName: 'OpenRouter' }))
      .toContain('OpenRouter 服务返回异常（HTTP 550）');
    expect(resolveMobileErrorExplain({ message: '550 status code (no body)', providerId: 'custom', providerName: 'OpenRouter' }, t))
      .toMatchObject({ title: '为什么返回服务异常', summary: expect.stringContaining('HTTP 550') });

    expect(localizeAgentError('user_model_access_denied', null, '403', undefined, undefined, { providerId: 'anthropic' }))
      .toContain('当前 Anthropic 账号无权访问此模型');
    expect(resolveMobileErrorExplain({ message: '403', reason: 'user_model_access_denied', providerId: 'anthropic' }, t))
      .toMatchObject({ title: '为什么无权访问此模型' });

    expect(localizeAgentError(null, null, 'insufficient_quota', undefined, undefined, { providerId: 'anthropic' }))
      .toContain('Anthropic 账户配额或余额不足');
    expect(resolveMobileErrorExplain({ message: 'insufficient_quota', providerId: 'anthropic' }, t))
      .toMatchObject({ title: '为什么提示配额或余额不足' });
    expect(resolveMobileErrorExplain({ message: 'insufficient_quota', providerId: 'xd' }, t)).toBeNull();

    expect(localizeAgentError('acp-usage-limit', null, 'limit', undefined, undefined, { providerId: 'openai' }))
      .toContain('OpenAI 账号已达到用量上限');
    expect(resolveMobileErrorExplain({ message: 'limit', reason: 'acp-usage-limit', providerId: 'openai' }, t))
      .toMatchObject({ title: '为什么达到用量上限' });

    expect(resolveMobileErrorExplain({ message: 'invalid_encrypted_content', providerId: 'openai' }, t))
      .toMatchObject({ title: '为什么无法读取部分历史内容', summary: expect.stringContaining('OpenAI') });

    expect(buildMobileChatErrorExplain('failedSamplingAttempt', t))
      .toMatchObject({ title: '为什么会显示未完成的回复' });
  });

  it.each(['502.00 MiB', '503.60 MiB', '504.99 GiB', '529.00 GiB'])(
    'does not read the free-space size %s in Pi extension load diagnostics as an HTTP status',
    (size) => {
      const message = 'LAZY_CREATE_FAILED: pi process exited (code=1, signal=null)\nPi startup stderr:\n'
        + 'Error: Failed to load extension "cindy-bridge.ts": Failed to load extension: EDQUOT: unknown error, write\n'
        + `- free space on that volume: ${size}\n- write probe: ok`;
      const t = i18n.t.bind(i18n);
      expect(isMobileNetworkError(message)).toBe(false);
      expect(isMobileOverloadError(message)).toBe(false);
      expect(isTransientRetryableAgentError(message)).toBe(false);
      expect(localizeAgentError(null, null, message)).toBeNull();
      expect(resolveMobileErrorExplain({ message }, t)).toBeNull();
      expect(isMobileNetworkError(`${message}\nHTTP 503`)).toBe(true);
      expect(isMobileOverloadError(`${message}\nHTTP 529`)).toBe(true);
    },
  );
});
