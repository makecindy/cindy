import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue';
import { createSchedulerQueueBridge, prepareQueuedPromptSnapshot, type SchedulerQueuedPromptRequest } from '../schedulerQueueBridge';

const req = (patch: Partial<SchedulerQueuedPromptRequest> = {}): SchedulerQueuedPromptRequest => ({
  sessionId: 'task', text: 'work', persistedContent: 'work',
  origin: { kind: 'scheduler', scheduleId: 's', scheduleName: 'Schedule' }, onAccepted: () => {}, ...patch,
});
const bridge = (discardAcceptedCallback = vi.fn()) => createSchedulerQueueBridge({
  coordinator: { ensureQueueRestored: async () => {}, isQueueRestored: () => true, isQueuePaused: () => false,
    hasPendingQueuedWork: () => false, hasQueuedItemWhere: () => false, remove: vi.fn() },
  isSessionBusy: () => false, getSessionMeta: async () => null, getSessionRowSnapshot: async () => null,
  createId: () => 'unused', discardAcceptedCallback, enqueue: async () => {},
});

describe('queued scheduler pre-send preparation', () => {
  it('hands off already retained legacy reports while paused without admitting new work', async () => {
    const origin = { kind: 'scheduler' as const, scheduleId: 'bgcmd:run', scheduleName: 'command' };
    let legacyQueued = true;
    const enqueue = vi.fn(async () => {});
    const queue = createSchedulerQueueBridge({
      coordinator: { ensureQueueRestored: async () => {}, isQueueRestored: () => true, isQueuePaused: () => true,
        hasPendingQueuedWork: () => false, hasQueuedItemWhere: (_sessionId, match) => legacyQueued && match({ clientId: 'old-random-id', origin } as AgentInputQueuedMessage), remove: vi.fn() },
      isSessionBusy: () => false, getSessionMeta: async () => ({}), getSessionRowSnapshot: async () => ({
        status: 'active', title: null, userSendAt: null, workingDir: null, workspaceKind: null, providerId: null,
      }),
      createId: () => 'unused', discardAcceptedCallback: vi.fn(), enqueue,
    });
    const report = req({ origin, clientId: origin.scheduleId, findDeliveredClientId: async () => undefined });
    await expect(queue.enqueuePrompt(report)).resolves.toEqual({ duplicate: true, duplicateClientId: 'old-random-id' });
    legacyQueued = false;
    await expect(queue.enqueuePrompt({ ...report, findDeliveredClientId: async () => 'history-id' })).resolves.toEqual({ duplicate: true, duplicateClientId: 'history-id' });
    await expect(queue.enqueuePrompt(report)).resolves.toEqual({ retry: true });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('anchors queued snapshots by stable client id and only combines the matching queued run signal', async () => {
    const queue = bridge();
    const run = new AbortController();
    const dispatch = new AbortController();
    const snapshots = { onTurnStart: vi.fn(async (_sessionId: string, _signal?: AbortSignal, _options?: { anchor?: string }) => {}) };
    const item = { clientId: 'stable-input' } as AgentInputQueuedMessage;
    queue.trackPrompt(item.clientId, req({ signal: run.signal }));
    await queue.prepareSnapshot(snapshots, 'task', item, dispatch.signal);
    expect(snapshots.onTurnStart).toHaveBeenLastCalledWith('task', expect.any(AbortSignal), { anchor: item.clientId });
    const combined = snapshots.onTurnStart.mock.calls[0][1]!;
    run.abort();
    expect(combined.aborted).toBe(true);
    expect(dispatch.signal.aborted).toBe(false);
    await queue.prepareSnapshot(snapshots, 'other-task', item, dispatch.signal);
    expect(snapshots.onTurnStart).toHaveBeenLastCalledWith('other-task', dispatch.signal, { anchor: item.clientId });
    queue.onQueueAccepted('task', item.clientId);
    await queue.prepareSnapshot(snapshots, 'task', item, dispatch.signal);
    expect(snapshots.onTurnStart).toHaveBeenLastCalledWith('task', dispatch.signal, { anchor: item.clientId });
    await prepareQueuedPromptSnapshot(snapshots, 'task', item, dispatch.signal);
    expect(snapshots.onTurnStart).toHaveBeenLastCalledWith('task', dispatch.signal, { anchor: item.clientId });
    await queue.prepareSnapshot(snapshots, 'task', { ...item, clientId: '' }, dispatch.signal);
    expect(snapshots.onTurnStart).toHaveBeenLastCalledWith('task', dispatch.signal);
  });

  it('finishes once before the queued send captures its runtime', async () => {
    const events: string[] = [];
    const queue = bridge();
    queue.trackPrompt('queued-1', req({ onPreparing: async () => { events.push('prepare'); } }));
    const send = async () => {
      await queue.runSchedulerQueuedPreparation('task', 'queued-1');
      events.push('capture-session');
    };
    await send();
    await send();
    expect(events).toEqual(['prepare', 'capture-session', 'capture-session']);
    const source = readFileSync(resolve(__dirname, '../register.ts'), 'utf8');
    const lockBody = source.slice(source.indexOf('const sendToAgentAccepted: typeof'),
      source.indexOf('contextOverflowRolloverHolder =', source.indexOf('const sendToAgentAccepted: typeof')));
    expect(lockBody.indexOf('runSchedulerQueuedPreparation(')).toBeGreaterThan(lockBody.indexOf('withSendToSessionLock('));
    expect(lockBody.indexOf('runSchedulerQueuedPreparation(')).toBeLessThan(lockBody.lastIndexOf('sendToAgentAcceptedUnlocked(...args));'));
  });

  it('rejects the queued send on preparation failure and reports it once', async () => {
    const error = new Error('target window cannot be prepared');
    const onPreparationFailed = vi.fn();
    const onFailure = vi.fn();
    const queue = bridge(onFailure);
    queue.trackPrompt('queued-2', req({ onPreparing: async () => { throw error; }, onPreparationFailed }));
    await expect(queue.runSchedulerQueuedPreparation('task', 'queued-2')).rejects.toMatchObject({
      name: 'SchedulerQueuedPreparationError', cause: error,
    });
    expect(onPreparationFailed).toHaveBeenCalledExactlyOnceWith(error);
    expect(onFailure).toHaveBeenCalledOnce();
    await queue.runSchedulerQueuedPreparation('task', 'queued-2');
    expect(onPreparationFailed).toHaveBeenCalledOnce();
  });

  it('does not let a late preparation failure remove a newer receipt', async () => {
    const failure = Promise.withResolvers<void>();
    const discard = vi.fn(), newer = vi.fn(), olderFailed = vi.fn();
    const queue = bridge(discard);
    queue.trackPrompt('same', req({ onPreparing: () => failure.promise, onPreparationFailed: olderFailed }));
    const old = queue.runSchedulerQueuedPreparation('task', 'same');
    const rejected = expect(old).rejects.toThrow('Scheduled prompt preparation failed');
    queue.trackPrompt('same', req({ onPreparing: newer, onDiscarded: discard }));
    failure.reject(new Error('old run failed'));
    await rejected;
    expect(olderFailed).toHaveBeenCalledOnce();
    expect(discard).not.toHaveBeenCalled();
    await queue.runSchedulerQueuedPreparation('other-task', 'same');
    expect(newer).not.toHaveBeenCalled();
    await queue.runSchedulerQueuedPreparation('task', 'same');
    expect(newer).toHaveBeenCalledOnce();
    queue.takeQueueDiscarded('task', 'same')?.();
    queue.takeQueueDiscarded('task', 'same')?.();
    expect(discard).toHaveBeenCalledOnce();
  });

});
