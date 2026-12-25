import { describe, expect, it } from 'vitest';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import {
  dispatchReplyTargetOf,
  isReceiptRouteEligibleArgs,
  resolveSendToSessionDispatchReceipt,
} from '../dispatchReceipt.js';
import { sessionQueueOriginForDispatcher } from '../sessionControlService.js';
import { queuedTurnBatchSource } from '../queuedTurnBatch.js';

type SessionOrigin = Extract<NonNullable<AgentInputQueuedMessage['origin']>, { kind: 'session' }>;

function dispatched(origin: Partial<SessionOrigin> = {}, extra: Partial<AgentInputQueuedMessage> = {}): AgentInputQueuedMessage {
  return {
    clientId: 'dispatch-1',
    text: 'Fix the issue',
    persistedContent: 'Fix the issue',
    model: 'model',
    effort: '',
    permissionMode: 'auto',
    workingDir: '/tmp/test',
    chatMessage: { clientId: 'dispatch-1', role: 'user', content: 'Fix the issue' },
    createOpts: { agentKind: 'codex', workingDir: '/tmp/test', model: 'model' },
    origin: { kind: 'session', senderSessionId: 'dispatcher', displayText: 'Fix the issue', ...origin },
    ...extra,
  };
}

describe('dispatch reply target', () => {
  it('names the local task that dispatched the active input', () => {
    expect(dispatchReplyTargetOf(dispatched())).toBe('dispatcher');
    expect(dispatchReplyTargetOf(dispatched({ senderBotId: 'bot', senderBotName: 'Group' }))).toBe('dispatcher');
  });

  it('does not treat receipts, remote, group, plugin or guest inputs as a dispatch', () => {
    const blocked: AgentInputQueuedMessage[] = [
      dispatched({ dispatchReceipt: { status: 'done' } }),
      dispatched({ dispatchReceipt: {} }),
      dispatched({ senderSessionId: 'device-2::dispatcher' }),
      dispatched({ senderSessionId: '' }),
      dispatched({ replyUnavailable: true }),
      dispatched({ groupReplyUnavailable: true }),
      dispatched({ groupThread: { groupId: 'g', speakerId: 's' } as SessionOrigin['groupThread'] }),
      dispatched({ groupRequest: { groupId: 'g', speakerId: 's' } as SessionOrigin['groupRequest'] }),
      dispatched({ pluginReply: { pluginId: 'plugin' } }),
      dispatched({}, { sourcePlugin: { pluginId: 'plugin' } as AgentInputQueuedMessage['sourcePlugin'] }),
      dispatched({}, { sharedTaskAuthor: { memberId: 'm' } as AgentInputQueuedMessage['sharedTaskAuthor'] }),
      dispatched({}, { directSessionRecovery: { permissionMode: null, planMode: false } }),
      { ...dispatched(), origin: { kind: 'orca', senderLabel: 'Worker', senderSessionId: 'dispatcher' } },
      { ...dispatched(), origin: undefined },
    ];
    for (const item of blocked) expect(dispatchReplyTargetOf(item)).toBeUndefined();
    expect(dispatchReplyTargetOf(null)).toBeUndefined();
  });

  it('matches only send_to_session replies to that exact local task', () => {
    const call = (args: unknown, tool = 'send_to_session', server = 'cindy_helper') => ({ server, tool, args });
    expect(resolveSendToSessionDispatchReceipt(call({ target_session_id: 'dispatcher', message: 'x' }), 'dispatcher'))
      .toEqual({ targetSessionId: 'dispatcher' });
    expect(resolveSendToSessionDispatchReceipt(call({ target_session_id: 'local::dispatcher', message: 'x', receipt_status: 'failed' }), 'dispatcher'))
      .toEqual({ targetSessionId: 'dispatcher', status: 'failed' });
    for (const request of [
      call({ target_session_id: 'other', message: 'x' }),
      call({ target_session_id: 'device-2::dispatcher', message: 'x' }),
      call({ target_session_id: 'cindy://session/dispatcher', message: 'x' }),
      call({ message: 'x' }),
      call(['dispatcher']),
      call({ session_id: 'dispatcher', message: 'x' }, 'steer_session'),
      call({ target_session_id: 'dispatcher', message: 'x' }, 'send_to_session', 'cindy_orca'),
    ]) {
      expect(resolveSendToSessionDispatchReceipt(request, 'dispatcher')).toBeUndefined();
    }
    expect(resolveSendToSessionDispatchReceipt(call({ target_session_id: 'dispatcher', message: 'x' }), undefined)).toBeUndefined();
  });

  it('limits the receipt route to message, delivery, silent and receipt status', () => {
    expect(isReceiptRouteEligibleArgs({ target_session_id: 'd', message: 'x', delivery: 'steer', silent: true, receipt_status: 'done' })).toBe(true);
    for (const extra of ['file_paths', 'expires_at', 'device', 'title', 'use_worktree', 'model']) {
      expect(isReceiptRouteEligibleArgs({ target_session_id: 'd', message: 'x', [extra]: 'v' })).toBe(false);
    }
    expect(isReceiptRouteEligibleArgs(null)).toBe(false);
  });
});

describe('receipt origin', () => {
  it('records the receipt on the delivered message and keeps receipts out of ordinary batches', () => {
    const receipt = sessionQueueOriginForDispatcher({ dispatcherSessionId: 'executor', message: 'Done', dispatchReceipt: { status: 'done' } });
    expect(receipt).toMatchObject({ kind: 'session', senderSessionId: 'executor', dispatchReceipt: { status: 'done' } });
    expect(sessionQueueOriginForDispatcher({ dispatcherSessionId: 'executor', message: 'Done', dispatchReceipt: {} }))
      .toMatchObject({ dispatchReceipt: {} });
    expect(sessionQueueOriginForDispatcher({ dispatcherSessionId: 'executor', message: 'Done' })).not.toHaveProperty('dispatchReceipt');
    const plain = queuedTurnBatchSource(dispatched({ senderSessionId: 'executor' }));
    const done = queuedTurnBatchSource(dispatched({ senderSessionId: 'executor', dispatchReceipt: { status: 'done' } }));
    const failed = queuedTurnBatchSource(dispatched({ senderSessionId: 'executor', dispatchReceipt: { status: 'failed' } }));
    expect(plain).toBe(`session:${JSON.stringify(['executor', ''])}`);
    expect(new Set([plain, done, failed]).size).toBe(3);
  });
});
