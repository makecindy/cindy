import { afterEach, describe, expect, it, vi } from 'vitest';
import { SUPPORTED_LOCALES } from '@/i18n/locale';
import { i18n } from '@/i18n';
import {
  describeNonRetryableAgentError,
  isTransientRetryableAgentError,
  localizeAgentError,
} from '@/session/agentErrorI18n';
import {
  resolveSessionTailBanner,
  type ResolveSessionTailBannerInput,
} from '@/session/sessionTailBannerModel';
import type { RemoteMessage } from '@/session/types';

const boundary = vi.hoisted(() => {
  const rejectUnexpected = () => { throw new Error('unexpected device environment/cache operation in pure error test'); };
  return { env: vi.fn(rejectUnexpected), cache: vi.fn(rejectUnexpected) };
});
vi.mock('@/config/env', () => ({
  DEVICE_LINK_API_BASE_URL: 'https://relay.example.invalid',
  getOfficialDeviceLinkApiBaseUrl: boundary.env,
  setDeviceLinkApiBaseOverride: boundary.env,
}));
vi.mock('@/session/mobileColdStartCache', () => ({
  coldStartRelayKey: boundary.cache,
  setColdStartRelayRoute: boundary.cache,
}));
vi.mock('@/i18n', async () => {
  const { createInstance } = await import('i18next');
  const instance = createInstance();
  await instance.init({
    resources: {
      'en': { common: { session: (await import('../i18n/locales/en/session.json')).default } },
      'zh-CN': { common: { session: (await import('../i18n/locales/zh-CN/session.json')).default } },
      'zh-TW': { common: { session: (await import('../i18n/locales/zh-TW/session.json')).default } },
      'zh-Hans-x-lzh': { common: { session: (await import('../i18n/locales/zh-Hans-x-lzh/session.json')).default } },
      'zh-Hant-x-lzh': { common: { session: (await import('../i18n/locales/zh-Hant-x-lzh/session.json')).default } },
      'de': { common: { session: (await import('../i18n/locales/de/session.json')).default } },
      'es': { common: { session: (await import('../i18n/locales/es/session.json')).default } },
      'fr': { common: { session: (await import('../i18n/locales/fr/session.json')).default } },
      'id': { common: { session: (await import('../i18n/locales/id/session.json')).default } },
      'ja': { common: { session: (await import('../i18n/locales/ja/session.json')).default } },
      'ko': { common: { session: (await import('../i18n/locales/ko/session.json')).default } },
      'pt-BR': { common: { session: (await import('../i18n/locales/pt-BR/session.json')).default } },
      'pt-PT': { common: { session: (await import('../i18n/locales/pt-PT/session.json')).default } },
    },
    lng: 'en',
    fallbackLng: false,
    defaultNS: 'common',
    ns: ['common'],
    interpolation: { escapeValue: false },
    returnNull: false,
  });
  return { i18n: instance, default: instance };
});
afterEach(() => {
  expect(boundary.env).not.toHaveBeenCalled();
  expect(boundary.cache).not.toHaveBeenCalled();
});

const warning = 'Model output contains an unrecoverable tool call. Previously delivered tool calls must not be executed again on retry.';
const prefixed = `stream disconnected before completion: ${warning}`;
const key = 'session.tail.codexUnrecoverableToolCall';

function errorRow(content: Record<string, unknown>): RemoteMessage {
  return {
    id: 'e1', clientId: 'e1', sessionId: 's1', role: 'error',
    content: JSON.stringify(content), toolUseId: null, agentMeta: null,
    createdAt: '2026-01-01T00:00:02.000Z',
  };
}
function baseInput(patch: Partial<ResolveSessionTailBannerInput> = {}): ResolveSessionTailBannerInput {
  return {
    messages: [], session: null,
    projection: { error: null, credentialSwitchWait: null },
    isSessionStreaming: false, continuationInFlight: false,
    sessionMetadataSyncedForConnection: true, interruptAcked: false,
    hiddenErrorClientIds: new Set(), ...patch,
  };
}

describe('exact unrecoverable tool-call warning in pure mobile error presentation', () => {
  it.each(SUPPORTED_LOCALES)('localizes all four exact raw/reason cases without changing recovery state in %s', async locale => {
    await i18n.changeLanguage(locale);
    const summary = i18n.getResource(locale, 'common', key);
    expect(summary).toBeTypeOf('string');
    expect(summary).not.toBe(i18n.t('session.tail.replyFailed'));
    for (const message of [warning, prefixed]) {
      for (const reason of [undefined, 'codex-unrecoverable-tool-call']) {
        expect(localizeAgentError(reason, null, message)).toBe(summary);
        expect(resolveSessionTailBanner(baseInput({ messages: [errorRow({ message, reason })] })))
          .toMatchObject({
            kind: 'error-tail', clientId: 'e1', text: summary, rawError: message,
            reason: reason ?? null, continueKind: 'error', retryable: true,
          });
        expect(describeNonRetryableAgentError(message, reason)).toBeNull();
        expect(isTransientRetryableAgentError(message, reason)).toBe(false);
      }
    }
  });

  it('uses the explicit caution in Chinese and English, not a promise of retry or a completed action', async () => {
    await i18n.changeLanguage('zh-CN');
    expect(localizeAgentError(undefined, null, warning))
      .toBe('模型返回了无法恢复的工具调用。继续前请核对已有结果，不要重复执行此前已交付的工具调用。');
    await i18n.changeLanguage('en');
    expect(localizeAgentError(undefined, null, warning))
      .toBe('The model returned an unrecoverable tool call. Check existing results before continuing. Do not repeat tool calls that were already delivered.');
  });

  it.each([
    'Request failed before sending',
    `Quoted from a report: ${warning}`,
    warning.slice(0, -1),
    `${warning} Other error.`,
    `stream disconnected before completion: ${warning} Other error.`,
  ])('keeps a generic or near-match error unchanged (%s)', async message => {
    await i18n.changeLanguage('zh-CN');
    expect(localizeAgentError(undefined, null, message)).toBeNull();
    expect(resolveSessionTailBanner(baseInput({ messages: [errorRow({ message })] })))
      .toMatchObject({ kind: 'error-tail', text: i18n.t('session.tail.replyFailed'), rawError: message, retryable: true });
  });

  it('does not override a classified safety refusal', async () => {
    await i18n.changeLanguage('zh-CN');
    const reason = 'provider-safety-refusal';
    expect(localizeAgentError(reason, null, warning)).toBe(i18n.t('session.tail.providerSafetyRefusal'));
    expect(resolveSessionTailBanner(baseInput({ messages: [errorRow({ message: warning, reason })] })))
      .toMatchObject({ kind: 'error-tail', text: i18n.t('session.tail.providerSafetyRefusal'), rawError: warning, retryable: false });
  });

  it('preserves the ordinary stream interruption and the generic future reason without the exact message', async () => {
    await i18n.changeLanguage('zh-CN');
    const message = 'stream disconnected before completion: stream closed before response.completed';
    expect(localizeAgentError('upstream-stream-interrupted', null, message))
      .toBe(i18n.t('session.tail.streamInterrupted'));
    expect(localizeAgentError('codex-unrecoverable-tool-call', null, 'Unrelated error')).toBeNull();
  });

  it('still suppresses a tail error when a newer error is present or recovery is already in flight', async () => {
    const messages = [errorRow({ message: warning })];
    expect(resolveSessionTailBanner(baseInput({ messages, projection: { error: 'New error', credentialSwitchWait: null } }))).toBeNull();
    expect(resolveSessionTailBanner(baseInput({ messages, continuationInFlight: true }))).toBeNull();
  });
});
