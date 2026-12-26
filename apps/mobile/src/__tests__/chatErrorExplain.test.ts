import { beforeAll, describe, expect, it } from 'vitest';
import { CLAUDE_REFUSAL_FALLBACK_UNAVAILABLE_MESSAGE } from '@cindy/maker-shared/error-redaction';
import { i18n } from '@/i18n';
import { localizeAgentError } from '@/session/agentErrorI18n';
import {
  buildMobileChatErrorExplain,
  isMobileQuotaExhaustedError,
  resolveMobileErrorExplain,
  resolveMobileExternalProviderName,
} from '@/session/chatErrorExplain';

const piStartupWithTempDiagnostics = (unitLine: string, stderr = 'Failed to load extension: EDQUOT, write', probe = 'ok') =>
  [
    'LAZY_CREATE_FAILED: pi process exited',
    'Pi startup stderr:',
    stderr,
    'Pi extension load reported a space or quota error; the failing location is unknown.',
    '- Local system temp directory diagnostics (for reference):',
    ...(unitLine ? [`- free space on that volume: ${unitLine}`] : []),
    `- write probe: ${probe}`,
    '- JITI_FS_CACHE=0 disables jiti filesystem caching for this Pi session; extensions may still write to other locations. Volume free space does not reflect per-user quotas.',
  ].join('\n');

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

describe('mobile chatErrorExplain & provider attribution', () => {
  it.each(['502.25 MiB', '503.25 MiB', '504.25 GiB', '529.25 MiB', '503 B', ''])(
    'does not present Pi temporary volume diagnostics as an upstream error (%s)',
    (size) => {
      const message = piStartupWithTempDiagnostics(size, undefined, 'failed (EDQUOT)');
      expect(localizeAgentError(undefined, null, message)).toBeNull();
      expect(resolveMobileErrorExplain({ message }, i18n.t.bind(i18n))).toBeNull();
    },
  );

  it('retains typed and contextual upstream errors even when Pi diagnostics are attached', () => {
    const message = piStartupWithTempDiagnostics('529.25 MiB');
    expect(localizeAgentError('upstream-server-error', null, message)).toBe(i18n.t('session.tail.upstreamServerError'));
    expect(localizeAgentError(undefined, null, piStartupWithTempDiagnostics('529.25 MiB', 'HTTP 503 Service Unavailable')))
      .toBe(i18n.t('session.tail.networkUnreachable'));
    const actualOverload = piStartupWithTempDiagnostics('503.25 MiB', 'HTTP 529 overloaded_error');
    expect(localizeAgentError(undefined, null, actualOverload)).toBe(i18n.t('session.tail.overloadBusy'));
    expect(resolveMobileErrorExplain({ message: actualOverload }, i18n.t.bind(i18n)))
      .toMatchObject({ title: i18n.t('message.errorExplain.overload.title') });
  });

  it('shows the mobile language variant with the plugin name instead of interpreting HTTP status in the text', () => {
    expect(localizeAgentError('acp-action-required', null, 'HTTP 529. Contact your administrator.', undefined, undefined, {
      pluginEngineName: 'Example Worker',
      actionRequired: { userMessages: { zh: '请联系管理员关联组织。' }, action: 'open-plugin-settings' },
    })).toBe('Example Worker：请联系管理员关联组织。');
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
});
