import { describe, expect, it, vi } from 'vitest';
import { AUTO_REVIEW_USER_INTENT, appendAutoReviewUserIntent } from '@cindy/maker-core';
import { createMakerSteerTransaction, type MakerSteerTransactionDeps } from '../makerSteerTransaction.js';
import { createWireNoteMemory } from '../wireNoteMemory.js';
import { FORWARDED_REQUEST_RECEIPT } from '../../../shared/forwardedRequest.js';
import { AUTO_REVIEW_DELEGATED_CONTINUATION, type AutoReviewHistoryMessage } from '../autoReviewUserIntent.js';

function setup(history: AutoReviewHistoryMessage[]) {
  const session = {
    id: 'session-1',
    agentKind: 'codex',
    capabilities: { sameTurnSteer: { supported: true } },
    isTurnRunning: () => true,
    getTurnGeneration: () => 1,
    steer: vi.fn(async (_message: unknown, _opts?: Record<PropertyKey, unknown>) => undefined),
  };
  const deps: MakerSteerTransactionDeps = {
    maker: {
      getSession: () => session as never,
      getSessionMeta: async () => ({ title: 't' }),
    },
    assertInputAllowed: async () => undefined,
    assertInputCurrent: () => undefined,
    prepareUserMessageForAgent: async (_id, message) => message as never,
    readReplyQuoteNote: async () => null,
    readAutoReviewHistory: async () => history,
    readSessionSource: async () => null,
    getHostSourceDevice: () => ({ deviceId: 'mac-1', name: 'Mac' }),
    getResolvedMainLocale: () => 'zh-CN',
    getMainClassicalStyle: () => 'plain',
    wireNoteMemory: createWireNoteMemory(),
    inputHandoffSteerNote: () => null,
    inputHandoffNoteDelivered: () => undefined,
    mcpAppModelContext: async () => ({ text: '', assertCurrent: async () => {}, consume: () => {} }),
    publishUiSessionIntervention: () => undefined,
    log: { info: () => undefined, warn: () => undefined, debug: () => undefined },
  };
  return { session, steer: createMakerSteerTransaction(deps) };
}

describe('task receipt review intent at the steer transaction', () => {
  const ownerText = '把项目任务修好并跑通相关测试。';
  const receiptText = '任务完成：已修复问题并跑通相关测试。';
  const receipt = (sessionId: string, clientId: string) => ({
    kind: 'agent-request' as const,
    request: { sessionId, clientId, plainBody: true as const },
  });
  const ownerHistory: AutoReviewHistoryMessage[] = [{
    clientId: 'owner-1',
    role: 'user',
    content: ownerText,
    agentMeta: { delivery: 'turn', autoReviewUserText: ownerText },
  }];

  it.each([
    { label: 'a receipt whose client id is not in the session history', history: ownerHistory, clientId: 'other-message' },
    { label: 'a receipt whose original grant was cleared', history: [], clientId: 'owner-1' },
  ])('clears the live review intent for $label', async ({ history, clientId }) => {
    const { session, steer } = setup(history);
    await steer('session-1', receiptText, {
      [AUTO_REVIEW_DELEGATED_CONTINUATION]: true,
      [FORWARDED_REQUEST_RECEIPT]: receipt('session-1', clientId),
    });
    const opts = session.steer.mock.calls[0]?.[1];
    expect(opts?.[AUTO_REVIEW_USER_INTENT]).toBe('');
    expect(opts?.[AUTO_REVIEW_DELEGATED_CONTINUATION]).toBeUndefined();
    expect(appendAutoReviewUserIntent(ownerText, receiptText, opts as never)).toBe('');
  });

  it('keeps the original grant when the receipt matches an owner input in history', async () => {
    const { session, steer } = setup(ownerHistory);
    await steer('session-1', receiptText, {
      [AUTO_REVIEW_DELEGATED_CONTINUATION]: true,
      [FORWARDED_REQUEST_RECEIPT]: receipt('session-1', 'owner-1'),
    });
    const opts = session.steer.mock.calls[0]?.[1];
    expect(opts?.[AUTO_REVIEW_USER_INTENT]).toBe(ownerText);
    expect(opts?.[AUTO_REVIEW_DELEGATED_CONTINUATION]).toBe(true);
    expect(appendAutoReviewUserIntent(ownerText, receiptText, opts as never)).toBe(ownerText);
  });
});
