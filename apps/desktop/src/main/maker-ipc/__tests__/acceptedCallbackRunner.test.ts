import { QUEUED_TURN_BATCH } from '../queuedTurnBatch.js';
import { describe, expect, it, vi } from 'vitest';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { createQueuedAcceptedCallbacks } from '../queuedAcceptedCallbacks.js';

import {
  AcceptedCallbackDispatchCancelled,
  runAcceptedCallback,
  runAcceptedRollback,
} from '../acceptedCallbackRunner.js';

function createLog() {
  return { warn: vi.fn() };
}

describe('queued acceptance settlement', () => {
  const item: AgentInputQueuedMessage = {
    clientId: 'queued', text: 'continue', persistedContent: 'continue',
    model: 'test', effort: '', permissionMode: 'ask', workingDir: '/tmp',
    chatMessage: { clientId: 'queued', role: 'user', content: 'continue' },
    createOpts: { agentKind: 'claude-code', model: 'test', workingDir: '/tmp' },
  };
  const sendOpts = { persistUserMessage: { clientId: item.clientId, content: item.text, delivery: 'turn' as const } };

  it('commits accepted side effects once only after dispatch succeeds', async () => {
    const callbacks = createQueuedAcceptedCallbacks();
    const events: string[] = [];
    callbacks.register(item.clientId, () => { events.push('accepted'); },
      () => { events.push('rollback'); }, () => { events.push('commit'); });
    await callbacks.run('s', item);
    expect(events).toEqual(['accepted']);
    const outcome = { kind: 'session-dispatch' as const, source: 'orca', dispatched: true as const };
    await callbacks.settle('s', sendOpts, outcome);
    await callbacks.settle('s', sendOpts, outcome);
    await callbacks.rollback('s', item.clientId);
    expect(events).toEqual(['accepted', 'commit']);
  });

  it('rolls back a cancelled acceptance once and never commits it', async () => {
    const callbacks = createQueuedAcceptedCallbacks();
    const rollback = vi.fn();
    const commit = vi.fn();
    const cancelled = new AcceptedCallbackDispatchCancelled('delivery revoked');
    callbacks.register(item.clientId, () => { throw cancelled; }, rollback, commit);
    await expect(callbacks.run('s', item)).rejects.toBe(cancelled);
    await callbacks.settle('s', sendOpts, { kind: 'session-dispatch', source: 'orca', dispatched: false,
      reason: 'cancelled-before-dispatch', message: 'delivery revoked', context: 'test' });
    await callbacks.rollback('s', item.clientId);
    expect(rollback).toHaveBeenCalledExactlyOnceWith('cancelled-before-dispatch');
    expect(commit).not.toHaveBeenCalled();
  });

  it('unwinds every accepted row in reverse order and commits each retry once', async () => {
    const callbacks = createQueuedAcceptedCallbacks();
    const second = { ...item, clientId: 'tail' };
    const options = { ...sendOpts, [QUEUED_TURN_BATCH]: [{ ...sendOpts.persistUserMessage!, clientId: second.clientId }] };
    const events: string[] = [];
    for (const row of [item, second]) callbacks.register(row.clientId,
      () => { events.push('accept:' + row.clientId); },
      () => { events.push('rollback:' + row.clientId); },
      () => { events.push('commit:' + row.clientId); });
    for (const row of [item, second]) await callbacks.run('s', row);
    await callbacks.settle('s', options, { kind: 'session-dispatch', source: 'orca', dispatched: false,
      reason: 'cancelled-before-dispatch', message: 'cancelled', context: 'test' });
    for (const row of [item, second]) await callbacks.run('s', row);
    const outcome = { kind: 'session-dispatch' as const, source: 'orca', dispatched: true as const };
    await callbacks.settle('s', options, outcome);
    await callbacks.settle('s', options, outcome);
    expect(events).toEqual([
      'accept:' + item.clientId, 'accept:tail', 'rollback:tail', 'rollback:' + item.clientId,
      'accept:' + item.clientId, 'accept:tail', 'commit:tail', 'commit:' + item.clientId,
    ]);
  });

  it('discarding an unaccepted item has no accepted, commit or rollback side effects', async () => {
    const callbacks = createQueuedAcceptedCallbacks();
    const accepted = vi.fn(), rollback = vi.fn(), commit = vi.fn();
    callbacks.register(item.clientId, accepted, rollback, commit);
    callbacks.discard(item.clientId);
    await callbacks.run('s', item);
    await callbacks.rollback('s', item.clientId);
    expect(accepted).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it('passes recovery context and refreshed createOpts permissions when rebinding a recovery item', async () => {
    const callbacks = createQueuedAcceptedCallbacks();
    const accepted = vi.fn();
    callbacks.register(item.clientId, accepted);
    const recoveryItem: AgentInputQueuedMessage = {
      ...item,
      clientId: 'recovered-1',
      autoResume: true,
      createOpts: {
        ...item.createOpts,
        permissionMode: 'bypassPermissions',
        planMode: false,
      },
    };
    await callbacks.run('s', recoveryItem, item.clientId);
    expect(accepted).toHaveBeenCalledExactlyOnceWith({
      recovered: true,
      permissionMode: 'bypassPermissions',
      planMode: false,
    });
  });
});

describe('runAcceptedCallback', () => {
  it('普通副作用失败只记日志,不拦派发', async () => {
    const log = createLog();
    await expect(
      runAcceptedCallback(
        () => {
          throw new Error('side effect blew up');
        },
        's1',
        'c1',
        log,
      ),
    ).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith('accepted callback failed', expect.objectContaining({
      sessionId: 's1',
      clientId: 'c1',
    }));
  });

  it('AcceptedCallbackDispatchCancelled 原样上抛,让调用方回滚派发', async () => {
    const log = createLog();
    const err = new AcceptedCallbackDispatchCancelled('queued heartbeat dispatch cancelled');
    await expect(runAcceptedCallback(() => { throw err; }, 's1', 'c1', log)).rejects.toBe(err);
    expect(log.warn).toHaveBeenCalledWith(
      'accepted callback cancelled this dispatch',
      expect.objectContaining({ sessionId: 's1', clientId: 'c1' }),
    );
  });

  it('异步抛出的取消信号同样上抛', async () => {
    const log = createLog();
    await expect(
      runAcceptedCallback(
        async () => {
          await Promise.resolve();
          throw new AcceptedCallbackDispatchCancelled('cancelled later');
        },
        's1',
        'c1',
        log,
      ),
    ).rejects.toBeInstanceOf(AcceptedCallbackDispatchCancelled);
  });

  it('没有回调时是 no-op', async () => {
    const log = createLog();
    await expect(runAcceptedCallback(undefined, 's1', 'c1', log)).resolves.toBeUndefined();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('rollback 失败照旧只记日志(取消信号也不例外 —— 回滚阶段已无派发可拦)', async () => {
    const log = createLog();
    await expect(
      runAcceptedRollback(
        () => {
          throw new AcceptedCallbackDispatchCancelled('too late to matter');
        },
        's1',
        'c1',
        log,
      ),
    ).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith('accepted rollback failed', expect.objectContaining({
      sessionId: 's1',
    }));
  });
});
