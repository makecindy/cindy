/**
 * errorMessageRestore.test.ts
 * ---------------------------------------------------------------------------
 * terminal error 持久化行(role='error',main 的 onTurnErrorEvent 落库)的历史
 * 恢复路径:mapServerMessages 把 DB 行还原成 ChatMessage(content=message 文案、
 * errorReason=稳定 i18n key),供 MessageStream 渲染 ErrorMessageCard。
 *
 * 背景:error 此前只存内存,后台失败重开会话毫无痕迹(红点无从追溯)。这组用例
 * 锁住恢复形态 —— 若映射分支被删或字段漂移,失败记录又会静默退化成生 JSON 兜底行。
 * 纯 reducer,node env。
 */

import { describe, it, expect } from 'vitest';

import { i18n } from '@/i18n';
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
    // 本表注释的一致性诉求: 同一条过载错误不能出现「尾部红条本地化、历史静态卡
    // 英文原文」的分裂。复用 banner 那条 key(不新增文案), 且 codex 改措辞也不影响
    // —— 判定走的是稳定 reason key, 不是原文。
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
        // 文案故意不含 `at capacity`: codex 改了措辞后历史行仍要能本地化。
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

  // 桥接关闭的英文终态在历史恢复后仍需显示本地化文案；最小输入为携带 reason 的错误行，tier: unit。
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

  // 测试价值：依据补充审阅要求，从实时流与历史恢复两条入口用原例 `This request was flagged for possible cybersecurity risk.` 验收，
  // 同时验证普通聊天消息与插件引用错误不被误归为安全拦截；生产入口 makerChatStore(live + mapServerMessages) / errorReasonI18nKey；
  // 最小失败输入为无新 reason 的历史 error 行及 turn-failed 实时事件；tier: unit。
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
