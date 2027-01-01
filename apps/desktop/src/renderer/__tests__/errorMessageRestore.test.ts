import { describe, it, expect } from 'vitest';

import { i18n, i18nReady } from '@/i18n';
import { localizeOutputLimit } from '@/components/chat/outputLimitI18n';
import { makerChatStore } from '@/lib/makerChatStore';
import type { Message } from '@/lib/ccAgent.types';
import { ERROR_REASON_I18N_KEYS, errorReasonI18nKey } from '@/components/chat/errorReasonI18n';
import { PROVIDER_SAFETY_REFUSAL_REASON } from '@cindy/maker-shared/error-redaction';
import { UPSTREAM_OVERLOAD_REASON } from '@/utils/overloadError';

const SESSION_ID = 's-err';

function errorRow(clientId: string, content: unknown): Message {
  return {
    id: `row-${clientId}`,
    clientId,
    sessionId: SESSION_ID,
    role: 'error',
    content,
    createdAt: '2026-07-03T00:00:00.000Z',
  } as unknown as Message;
}

describe('mapServerMessages — persisted terminal error rows', () => {
  it('restores unexecuted tool markup as a localized failure after reopening', () => {
    const mapped = makerChatStore.__mapServerMessagesForTest([
      errorRow('markup', { message: 'fallback', reason: 'unexecuted-tool-markup' }),
    ]);
    expect(mapped[0]).toMatchObject({ role: 'error', errorReason: 'unexecuted-tool-markup', isStreaming: false });
    expect(ERROR_REASON_I18N_KEYS[mapped[0]!.errorReason!]).toBe('logic.errors.unexecutedToolMarkup');
  });

  it('shows the text-only tool failure in the live banner', () => {
    try {
      makerChatStore.__applyStreamEventForTest(SESSION_ID, {
        sessionId: SESSION_ID, type: 'error', data: {
          message: 'fallback', reason: 'unexecuted-tool-markup', isTerminal: true,
        },
      });
      expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({
        errorReason: 'unexecuted-tool-markup', error: i18n.t('logic.errors.unexecutedToolMarkup'),
      });
    } finally { makerChatStore.purgeSession(SESSION_ID); }
  });

  it('maps Codex Auto reviewer failures to the stable localized reason key', () => {
    expect(ERROR_REASON_I18N_KEYS['codex-auto-review-unavailable']).toBe(
      'logic.errors.codexAutoReviewUnavailable',
    );
  });

  it('maps host shell-command policy blocks to stable localized copy', () => {
    expect(ERROR_REASON_I18N_KEYS['host-shell-command-blocked']).toBe(
      'logic.errors.hostShellCommandBlocked',
    );
  });

  it('maps force-retired errors to location-neutral copy for persisted rows', () => {
    expect(ERROR_REASON_I18N_KEYS['app-server-force-retired']).toBe(
      'chat.errorBanner.codexAppServerRetired',
    );
  });

  it('maps upstream overload to the same copy the tail banner uses', () => {
    expect(ERROR_REASON_I18N_KEYS['UPSTREAM_OVERLOADED']).toBe('chat.errorBanner.overloadBusyNoRetry');
    expect(ERROR_REASON_I18N_KEYS[UPSTREAM_OVERLOAD_REASON]).toBe(
      'chat.errorBanner.overloadBusyNoRetry',
    );
  });

  it('maps Codex reconnect stalls to the reconnect timeout copy', () => {
    expect(ERROR_REASON_I18N_KEYS.codex_reconnect_stalled).toBe(
      'logic.errors.codexReconnectStalled',
    );
  });

  it('maps oversized Codex history to its own copy, not the reconnect timeout', () => {
    expect(ERROR_REASON_I18N_KEYS.codex_history_oversized).toBe(
      'logic.errors.codexHistoryOversized',
    );
    expect(ERROR_REASON_I18N_KEYS.codex_history_oversized).not.toBe(
      ERROR_REASON_I18N_KEYS.codex_reconnect_stalled,
    );
  });

  it('maps an event-loop crash to the unfinished-turn copy, not the model-failure copy', () => {
    expect(ERROR_REASON_I18N_KEYS.session_event_loop_crashed).toBe('logic.errors.sessionInterrupted');
    expect(ERROR_REASON_I18N_KEYS.session_event_loop_crashed).not.toBe('logic.errors.turnFailed');
  });

  it('maps a session closed mid-turn to its own copy', () => {
    expect(ERROR_REASON_I18N_KEYS.session_closed_mid_turn).toBe('logic.errors.sessionClosedMidTurn');
  });

  it.each([
    [undefined, 'in parts'],
    [{ outputTokens: 100, reasoningTokens: 89 }, 'in parts'],
    [{ outputTokens: 100, reasoningTokens: 90 }, 'first step'],
    [{ outputTokens: 4096, reasoningTokens: 4096 }, 'first step'],
  ] as const)('offers recovery without assuming an adjustable reasoning level for %j', async (usage, action) => {
    await i18nReady;
    const text = localizeOutputLimit(i18n.getFixedT('en'), usage);
    expect(text).toContain(action);
    expect(text).not.toMatch(/reasoning effort|compact/i);
    if (usage) {
      expect(text).toContain(`${usage.outputTokens} output tokens`);
      expect(text).toContain(`${usage.reasoningTokens} reasoning tokens`);
    } else {
      expect(text).not.toContain('tokens');
    }
  });

  it('restores a Pi output limit for localized history rendering', () => {
    const mapped = makerChatStore.__mapServerMessagesForTest([
      errorRow('output-limit', { message: 'Pi reached the model output limit.', reason: 'output-limit', outputLimit: { outputTokens: 131072, reasoningTokens: 131064, secret: 'discard' } }),
    ]);
    expect(mapped[0]).toMatchObject({ role: 'error', errorReason: 'output-limit', isStreaming: false });
    expect(ERROR_REASON_I18N_KEYS[mapped[0]!.errorReason!]).toBe('logic.errors.outputLimit');
    expect(mapped[0]?.outputLimit).toEqual({ outputTokens: 131072, reasoningTokens: 131064 });
  });

  it('restores the overload reason from persisted rows so history can localize it', () => {
    const mapped = makerChatStore.__mapServerMessagesForTest([
      errorRow('e-overload', {
        message: 'The upstream declined this request.',
        reason: UPSTREAM_OVERLOAD_REASON,
      }),
    ]);
    expect(mapped[0]).toMatchObject({
      clientId: 'e-overload',
      role: 'error',
      errorReason: UPSTREAM_OVERLOAD_REASON,
    });
  });

  it.each(['bridge_stream_closed'])('maps the %s terminal reason to existing localized copy', (reason) => {
    const mapped = makerChatStore.__mapServerMessagesForTest([
      errorRow(reason, { message: 'raw English failure', reason }),
    ]);
    expect(mapped[0]).toMatchObject({ role: 'error', errorReason: reason });
    expect(ERROR_REASON_I18N_KEYS[mapped[0]!.errorReason!]).toBe('chat.errorBanner.replyFailed');
    expect(errorReasonI18nKey(mapped[0]!.errorReason, 'raw English failure')).toBe(
      'chat.errorBanner.replyFailed',
    );
  });

  it('restores message text and errorReason from structured content', () => {
    const mapped = makerChatStore.__mapServerMessagesForTest([
      errorRow('e1', {
        message: '任务执行失败（模型未返回错误详情）。',
        reason: 'turn-failed',
        sdkError: 'invalid_request',
      }),
    ]);
    expect(mapped).toHaveLength(1);
    expect(mapped[0]).toMatchObject({
      clientId: 'e1',
      role: 'error',
      content: '任务执行失败（模型未返回错误详情）。',
      errorReason: 'turn-failed',
      isStreaming: false,
    });
  });

  it('restores bounded tool-loop details for localized history rendering', () => {
    const mapped = makerChatStore.__mapServerMessagesForTest([
      errorRow('e-tool-loop', {
        message: '内部熔断详情：missing_required_field',
        reason: 'tool_use_loop_detected',
        toolLoop: { kind: 'contract', count: 3 },
      }),
    ]);

    expect(mapped[0]).toMatchObject({
      errorReason: 'tool_use_loop_detected',
      toolLoop: { kind: 'contract', count: 3 },
    });
  });

  it('omits errorReason when the row has no reason key', () => {
    const mapped = makerChatStore.__mapServerMessagesForTest([
      errorRow('e2', { message: 'upstream exploded' }),
    ]);
    expect(mapped[0].content).toBe('upstream exploded');
    expect(mapped[0].errorReason).toBeUndefined();
  });

  it('degrades to empty content on malformed rows instead of raw JSON', () => {
    const mapped = makerChatStore.__mapServerMessagesForTest([
      errorRow('e3', { unexpected: true }),
    ]);
    expect(mapped[0].role).toBe('error');
    expect(mapped[0].content).toBe('');
  });

  it('preserves string fallback content for compacted remote error rows', () => {
    const mapped = makerChatStore.__mapServerMessagesForTest([
      errorRow('e5', '[remote content truncated: payload too large]'),
    ]);
    expect(mapped[0]).toMatchObject({
      clientId: 'e5',
      role: 'error',
      content: '[remote content truncated: payload too large]',
      isStreaming: false,
    });
    expect(mapped[0].errorReason).toBeUndefined();
  });

  it('keeps timeline position relative to surrounding messages', () => {
    const user = {
      id: 'row-u1',
      clientId: 'u1',
      sessionId: SESSION_ID,
      role: 'user',
      content: 'PR #471 心跳跟进',
      createdAt: '2026-07-02T22:53:15.000Z',
    } as unknown as Message;
    const mapped = makerChatStore.__mapServerMessagesForTest([
      errorRow('e4', { message: '任务执行失败（模型未返回错误详情）。', reason: 'turn-failed' }),
      user,
    ]);
    expect(mapped.map((m) => m.role)).toEqual(['user', 'error']);
  });

  it('preserves and localizes the cybersecurity refusal across live stream and restored legacy history while leaving ordinary chat and plugin errors intact', () => {
    const cyberRefusal = 'This request was flagged for possible cybersecurity risk.';
    try {
      makerChatStore.__applyStreamEventForTest(SESSION_ID, {
        sessionId: SESSION_ID,
        type: 'error',
        data: { message: cyberRefusal, reason: 'turn-failed', isTerminal: true },
      });
      const liveSnap = makerChatStore.getSnapshot(SESSION_ID);
      expect(liveSnap.error).toBe(cyberRefusal);
      expect(errorReasonI18nKey(liveSnap.errorReason, liveSnap.error!)).toBe(
        'chat.errorBanner.providerSafetyRefusal',
      );
    } finally {
      makerChatStore.purgeSession(SESSION_ID);
    }

    const userQuote = {
      id: 'row-u-quote',
      clientId: 'u-quote',
      sessionId: SESSION_ID,
      role: 'user',
      content: cyberRefusal,
      createdAt: '2026-07-02T23:59:59.000Z',
    } as unknown as Message;
    const mapped = makerChatStore.__mapServerMessagesForTest([
      userQuote,
      errorRow('e-legacy-cyber', { message: cyberRefusal, reason: 'turn-failed' }),
      errorRow('e-typed-cyber', { message: cyberRefusal, reason: PROVIDER_SAFETY_REFUSAL_REASON }),
      errorRow('e-plugin-quote', {
        message: `Local plugin check failed: "${cyberRefusal}"`,
        reason: 'turn-failed',
      }),
    ]);
    expect(mapped[0]).toMatchObject({ role: 'user', content: cyberRefusal });
    expect(errorReasonI18nKey(mapped[1]!.errorReason, mapped[1]!.content)).toBe(
      'chat.errorBanner.providerSafetyRefusal',
    );
    expect(errorReasonI18nKey(mapped[2]!.errorReason, mapped[2]!.content)).toBe(
      'chat.errorBanner.providerSafetyRefusal',
    );
    expect(errorReasonI18nKey(mapped[3]!.errorReason, mapped[3]!.content)).toBe(
      'logic.errors.turnFailed',
    );
  });
});
