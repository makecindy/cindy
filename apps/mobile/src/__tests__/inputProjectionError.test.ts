import { describe, expect, it } from 'vitest';
import { CODEX_RESUME_NOT_READY_WIRE_MESSAGE } from '@cindy/maker-shared/agent-input-projection';
import { ACP_MODEL_NOT_OFFERED_MESSAGE } from '@cindy/maker-shared/error-redaction';

import {
  inputProjectionErrorI18nKey,
  isModelImageInputUnsupportedProjectionError,
  isPiImageInputUnsupportedProjectionError,
  workdirBlockedQueueHeadClientId,
} from '@/session/inputProjectionError';
import { i18n, SUPPORTED_LOCALES } from '@/i18n';

describe('isPiImageInputUnsupportedProjectionError', () => {
  it('recognizes the Desktop projection marker without depending on host locale', () => {
    const error = '[PI_IMAGE_INPUT_UNSUPPORTED] image input disabled';
    expect(isPiImageInputUnsupportedProjectionError(error)).toBe(true);
    expect(inputProjectionErrorI18nKey(error)).toBe('message.queue.piImageInputUnsupported');
  });

  it('recognizes the engine-agnostic MODEL_IMAGE_INPUT_UNSUPPORTED marker', () => {
    const error = '[MODEL_IMAGE_INPUT_UNSUPPORTED] image input disabled';
    expect(isModelImageInputUnsupportedProjectionError(error)).toBe(true);
    expect(isPiImageInputUnsupportedProjectionError(error)).toBe(false);
    expect(inputProjectionErrorI18nKey(error)).toBe('message.queue.modelImageInputUnsupported');
  });

  it('leaves ordinary remote errors untouched', () => {
    expect(isPiImageInputUnsupportedProjectionError('provider unavailable')).toBe(false);
  });

  it('maps the shared Codex resume marker to a locale key without exposing host diagnostics', () => {
    expect(
      inputProjectionErrorI18nKey(
        `LAZY_CREATE_FAILED: ${CODEX_RESUME_NOT_READY_WIRE_MESSAGE}`,
      ),
    ).toBe('message.queue.codexResumeNotReady');
    expect(
      inputProjectionErrorI18nKey(
        `[CODEX_FORK_STATE_UNAVAILABLE] ${CODEX_RESUME_NOT_READY_WIRE_MESSAGE}`,
      ),
    ).toBe('message.queue.codexResumeNotReady');
    expect(inputProjectionErrorI18nKey('provider unavailable')).toBeNull();
  });
});

describe('target model window refusal', () => {
  const refusal = 'target context window could not be verified; runtime selection was not changed';

  it.each([
    refusal,
    `[PRECONDITION_FAILED] ${refusal}`,
    `PRECONDITION_FAILED: ${refusal}`,
    `[PRECONDITION_FAILED] ${refusal} (catalog-stale: executor window missing)`,
    `${refusal}. Select another model.`,
    '[PRECONDITION_FAILED] target context window could not be verified (synthetic-reason: host-7f3a); runtime selection was not changed',
  ])('maps the protected switch refusal to its own locale key: %s', (error) => {
    expect(inputProjectionErrorI18nKey(error)).toBe('message.queue.targetModelWindowUnverified');
  });

  it.each([
    '[PRECONDITION_FAILED] Pi final context window on the execution computer could not be verified; runtime selection was not changed',
    '[PRECONDITION_FAILED] target context window or current usage could not be verified (target-window-unverified: missing); runtime selection was not changed',
    '[MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN] target context window or current usage could not be verified; runtime selection was not changed',
    '[MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN] target context window could not be verified; runtime selection was not changed',
    '[PRECONDITION_FAILED] remote model-window confirmation is unsupported; runtime selection was not changed',
    '[PRECONDITION_FAILED] Collaboration is off',
    'Synthetic upstream said: target context window could not be verified; runtime selection was not changed',
    `${refusal}d`,
  ])('leaves other refusals on their existing path: %s', (error) => {
    expect(inputProjectionErrorI18nKey(error)).toBeNull();
  });

  const stale = 'The remote model catalog is stale. Select the previous model or retry after the catalog refreshes.';
  const unverified = 'The target context window could not be verified in the remote catalog. Select the previous model or one with a known context window.';
  const unchecked = 'The remote catalog could not be checked. Select the previous model or one with a known context window.';

  describe.each([
    ['stale catalog', stale, 'message.queue.remoteModelCatalogStale'],
    ['unverified window', unverified, 'message.queue.targetModelWindowUnverified'],
    ['unchecked catalog', unchecked, 'message.queue.remoteModelCatalogUnchecked'],
  ])('%s', (_label, reason, key) => {
    it.each([
      `[PRECONDITION_FAILED] Cannot switch from claude-opus-5-5 to claude-opus-5-6. ${reason}`,
      `[PRECONDITION_FAILED] Cannot switch to gpt-5.5. ${reason}`,
      `[PRECONDITION_FAILED] Cannot switch from [redacted] to [redacted]. ${reason}`,
      `[PRECONDITION_FAILED] Cannot switch from vendor/model_1:free to Vendor.X/model-2. ${reason}`,
      `[PRECONDITION_FAILED] Cannot switch from siliconflow-cn/Qwen/Qwen3-32B to claude-opus-5-6. ${reason}`,
      `[PRECONDITION_FAILED] Cannot switch from gemma4:31b to vendor/team/model:free. ${reason}`,
      `PRECONDITION_FAILED: Cannot switch from old to new. ${reason}`,
      `Cannot switch from old to new. ${reason}\n`,
    ])('recognizes the named-model refusal: %s', (error) => {
      expect(inputProjectionErrorI18nKey(error)).toBe(key);
    });

    it.each([
      `[MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN] Cannot switch from old to new. ${reason}`,
      `[PRECONDITION_FAILED] [PERMISSION_DENIED] Cannot switch from old to new. ${reason}`,
      `Synthetic upstream said: Cannot switch from old to new. ${reason}`,
      `[PRECONDITION_FAILED] Cannot switch from old to new. ${reason} Sign in again.`,
      `[PRECONDITION_FAILED] Cannot switch from old to two words. ${reason}`,
      `[PRECONDITION_FAILED] Cannot switch from old to vendor//model. ${reason}`,
      `[PRECONDITION_FAILED] Cannot switch from old to vendor:tag/model. ${reason}`,
      `[PRECONDITION_FAILED] Cannot switch from old. ${reason}`,
      `[PRECONDITION_FAILED] ${reason}`,
    ])('leaves a similar failure on its existing path: %s', (error) => {
      expect(inputProjectionErrorI18nKey(error)).toBeNull();
    });
  });

  it.each([
    '[PRECONDITION_FAILED] Cannot switch from old to new.',
    '[PRECONDITION_FAILED] Cannot switch from old to new. The agent is still working.',
    '[PRECONDITION_FAILED] Cannot switch from old to new. The remote model catalog is stale. Select the previous model or one with a known context window.',
    '[PRECONDITION_FAILED] Cannot switch from old to new. The remote catalog could not be checked.',
    'Cannot switch provider route while the session is busy: synthetic-session',
    'CREDENTIAL_SWITCH_BUSY: Cannot switch Codex credential mode (oauth-bearer -> gateway-key) while local Codex session(s) are busy: synthetic-session',
    '[PRECONDITION_FAILED] model window switch could not be verified; runtime selection was not changed',
  ])('does not treat another blocked switch as an unverified window: %s', (error) => {
    expect(inputProjectionErrorI18nKey(error)).toBeNull();
  });

  it('distinguishes stale, unchecked and unverified guidance in every supported language', () => {
    for (const locale of SUPPORTED_LOCALES) {
      const t = i18n.getFixedT(locale);
      const staleMessage = t('message.queue.remoteModelCatalogStale');
      const uncheckedMessage = t('message.queue.remoteModelCatalogUnchecked');
      expect(new Set([staleMessage, uncheckedMessage, t('message.queue.targetModelWindowUnverified')]).size, locale).toBe(3);
      expect(staleMessage, locale).not.toContain('message.queue.');
      expect(uncheckedMessage, locale).not.toContain('message.queue.');
      if (locale !== 'en') {
        expect(staleMessage, locale).not.toBe(i18n.getFixedT('en')('message.queue.remoteModelCatalogStale'));
        expect(uncheckedMessage, locale).not.toBe(i18n.getFixedT('en')('message.queue.remoteModelCatalogUnchecked'));
      }
    }
  });

  it('resolves to its own guidance in every supported language without the wire text', () => {
    const english = i18n.getFixedT('en')('message.queue.targetModelWindowUnverified');
    expect(SUPPORTED_LOCALES.length).toBeGreaterThan(1);
    for (const locale of SUPPORTED_LOCALES) {
      const text = i18n.getFixedT(locale)('message.queue.targetModelWindowUnverified');
      expect(text, locale).not.toBe('message.queue.targetModelWindowUnverified');
      expect(text, locale).not.toMatch(/PRECONDITION_FAILED|runtime selection|could not be verified/);
      if (locale !== 'en') expect(text, locale).not.toBe(english);
    }
  });
});

describe('ACP model not offered at startup', () => {
  const key = 'message.queue.acpModelNotOffered';
  const emptyCatalog = 'The plugin engine did not load any available models when starting this session, so model "premium" could not be selected (network error or outbound proxy unreachable). Your selected model has been kept; check connectivity and retry.';

  it.each([
    `LAZY_CREATE_FAILED: ${ACP_MODEL_NOT_OFFERED_MESSAGE}`,
    `REHYDRATE_FAILED: ${ACP_MODEL_NOT_OFFERED_MESSAGE}`,
    'LAZY_CREATE_FAILED: The agent does not offer model "premium"',
    'REHYDRATE_FAILED: The agent does not offer model "premium"',
  ])('maps the current and older host wording: %s', (error) => {
    expect(inputProjectionErrorI18nKey(error)).toBe(key);
  });

  it.each([
    `LAZY_CREATE_FAILED: ${emptyCatalog}`,
    `REHYDRATE_FAILED: ${emptyCatalog}`,
    ACP_MODEL_NOT_OFFERED_MESSAGE,
    'The agent does not offer model "premium"',
    `SEND_FAILED: ${ACP_MODEL_NOT_OFFERED_MESSAGE}`,
    `LAZY_CREATE_FAILED: ${ACP_MODEL_NOT_OFFERED_MESSAGE} Try again.`,
    `LAZY_CREATE_FAILED: upstream said: ${ACP_MODEL_NOT_OFFERED_MESSAGE}`,
    'LAZY_CREATE_FAILED: [ACP_MODEL_NOT_OFFERED] Changed wording.',
    'LAZY_CREATE_FAILED: The agent did not select model "premium"',
    'LAZY_CREATE_FAILED: [MODEL_SELECTION_UNAVAILABLE] Select an available model before sending',
  ])('leaves other failures on their existing path: %s', (error) => {
    expect(inputProjectionErrorI18nKey(error)).toBeNull();
  });

  it('has its own guidance in every supported language', () => {
    const english = i18n.getFixedT('en')(key);
    for (const locale of SUPPORTED_LOCALES) {
      const text = i18n.getResource(locale, 'common', key);
      expect(text, locale).toBeTypeOf('string');
      expect(text, locale).not.toMatch(/ACP|LAZY_CREATE_FAILED|does not offer/);
      if (locale !== 'en') expect(text, locale).not.toBe(english);
    }
    expect(i18n.getFixedT('zh-CN')(key))
      .toBe('插件引擎未提供所选型号。任务所有者可尝试在输入框旁改选其他型号后重试。若没有可用型号，请检查引擎连接。');
    expect(i18n.getFixedT('zh-Hans-x-lzh')(key)).toContain('差事拥有者可试');
    expect(i18n.getFixedT('zh-Hant-x-lzh')(key)).toContain('差事擁有者可試');
  });
});

describe('missing working directory projection error', () => {
  const key = 'message.queue.workdirMissing';

  it('maps WORKDIR_MISSING projection errors and ignores unrelated messages', () => {
    expect(inputProjectionErrorI18nKey('WORKDIR_MISSING: working directory is missing for session s1')).toBe(key);
    expect(inputProjectionErrorI18nKey('WORKDIR_MISSING')).toBeNull();
    expect(inputProjectionErrorI18nKey('LAZY_CREATE_FAILED: WORKDIR_MISSING: other')).toBeNull();
  });

  it('has its own guidance in every supported language without raw wire text', () => {
    const english = i18n.getFixedT('en')(key);
    for (const locale of SUPPORTED_LOCALES) {
      const text = i18n.getResource(locale, 'common', key);
      expect(text, locale).toBeTypeOf('string');
      expect(text, locale).not.toMatch(/WORKDIR_MISSING/);
      if (locale !== 'en') expect(text, locale).not.toBe(english);
    }
    expect(i18n.getFixedT('zh-CN')(key))
      .toBe('该任务的工作目录已不存在，消息未发送。恢复原目录后重试，或新建任务继续。');
    for (const locale of SUPPORTED_LOCALES) {
      expect(i18n.getResource(locale, 'common', 'message.queue.workdirMissingStatus'), locale).toBeTypeOf('string');
    }
  });

  it('marks only the dispatchable queue head blocked by WORKDIR_MISSING', () => {
    const row = (clientId: string, held?: true) => ({ clientId, ...(held ? { held: true as const } : {}) }) as never;
    const base = {
      pendingQueue: [row('held-1', true), row('blocked-1')],
      queueHoldPerMessage: true,
      error: 'WORKDIR_MISSING: working directory is missing for session s1',
      recovery: { kind: 'queue-head', clientId: 'blocked-1', workdirFailureId: 'f1' },
    };
    expect(workdirBlockedQueueHeadClientId(base)).toBe('blocked-1');
    expect(workdirBlockedQueueHeadClientId({ ...base, recovery: { kind: 'queue-head', clientId: 'held-1' } })).toBeNull();
    expect(workdirBlockedQueueHeadClientId({ ...base, error: 'LAZY_CREATE_FAILED: other' })).toBeNull();
    expect(workdirBlockedQueueHeadClientId({ ...base, queueHoldPerMessage: false })).toBeNull();
    expect(workdirBlockedQueueHeadClientId({ ...base, recovery: { kind: 'active-turn', clientId: 'blocked-1' } })).toBeNull();
  });
});
