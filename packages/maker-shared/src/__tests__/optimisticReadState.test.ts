// Tier: unit. Pure production primitives for local-optimistic read state and
// network-recovery replay shared by Desktop and Mobile.
import { describe, expect, it, vi } from 'vitest';
import {
  canOptimisticallyClearRemoteActivity,
  chatReadOperationId,
  createChatOptimisticReadStore,
  createOptimisticMentionReadStore,
  createPendingRemoteReadQueue,
  createRemoteAttentionSuppression,
  isRemoteActivitySuppressed,
  type ChatOptimisticReadItem,
  type ChatOptimisticReadSendResult,
  type MentionReadBatch,
} from '../optimisticReadState';

describe('createChatOptimisticReadStore', () => {
  it('advances monotonically, overlays snapshots without mutating legacy undefined, and reconciles on catch-up', () => {
    let owner = 'acct-1';
    const store = createChatOptimisticReadStore({
      current: () => owner,
      isCurrent: (candidate) => candidate === owner,
    });

    expect(store.overlayReads('room-1', undefined)).toBeUndefined();
    expect(store.advance('room-1', null, '0')).toBe(false);
    expect(store.advance('room-1', null, 'not-a-seq')).toBe(false);

    expect(store.advance('room-1', null, '10')).toBe(true);
    expect(store.advance('room-1', null, '9')).toBe(false);
    expect(store.advance('room-1', null, '10')).toBe(false);
    expect(store.advance('room-1', 'root-1', '15')).toBe(true);
    expect(store.hasPending('room-1')).toBe(true);
    expect(store.effectiveReadSeq('room-1', null, '4')).toBe('10');
    expect(store.effectiveReadSeq('room-1', 'root-1', '20')).toBe('20');

    const baseReads = [
      { thread_key: 'main', read_seq: '4', marked_unread: true },
    ];
    const overlaid = store.overlayReads('room-1', baseReads);
    expect(overlaid).toEqual([
      { thread_key: 'main', read_seq: '10', marked_unread: false },
      { thread_key: 'root-1', read_seq: '15' },
    ]);
    // Original array is never mutated in place.
    expect(baseReads[0]?.read_seq).toBe('4');

    // Feeding an array returned by overlayReads back into reconcileReads must never self-confirm.
    store.reconcileReads('room-1', overlaid);
    expect(store.hasPending('room-1')).toBe(true);

    // Reconciling with server catch-up drops settled entries; identical reads return original ref.
    store.reconcileReads('room-1', [
      { thread_key: 'main', read_seq: '12' },
      { thread_key: 'root-1', read_seq: '15' },
    ]);
    expect(store.hasPending('room-1')).toBe(false);
    const freshReads = [{ thread_key: 'main', read_seq: '12' }];
    expect(store.overlayReads('room-1', freshReads)).toBe(freshReads);

    // Account switch immediately fences out prior owner entries.
    store.advance('room-1', null, '30');
    owner = 'acct-2';
    expect(store.hasPending('room-1')).toBe(false);
    expect(store.overlayReads('room-1', freshReads)).toBe(freshReads);
  });

  it('coalesces advances while in flight and replays transient failures on reconnect', async () => {
    const store = createChatOptimisticReadStore({
      current: () => 'acct-1',
      isCurrent: () => true,
    });
    const sent: ChatOptimisticReadItem[] = [];
    let resolveFirst!: (result: ChatOptimisticReadSendResult) => void;
    let attempt = 0;

    store.advance('room-1', null, '10');
    const firstFlush = store.flush((item) => {
      sent.push(item);
      attempt += 1;
      if (attempt === 1) {
        return new Promise((resolve) => { resolveFirst = resolve; });
      }
      if (attempt === 2) {
        return Promise.resolve({ status: 'retry', retryAfterMs: 5_000 });
      }
      return Promise.resolve({ status: 'ok', confirmedSeq: item.readSeq });
    }, { now: 1_000 });

    // Newer read arrives while seq 10 is still in flight -> must serialize and follow up with 25.
    store.advance('room-1', null, '25');
    resolveFirst({ status: 'ok', confirmedSeq: '10' });
    await firstFlush;

    expect(sent.map((item) => [item.readSeq, item.operationId])).toEqual([
      ['10', chatReadOperationId('room-1', null, '10')],
      ['25', chatReadOperationId('room-1', null, '25')],
    ]);
    // Second send failed transiently with 5s backoff -> stays pending and keeps optimistic seq 25.
    expect(store.hasPending('room-1')).toBe(true);
    expect(store.effectiveReadSeq('room-1', null, '10')).toBe('25');

    // Before backoff expires, normal flush skips; reconnect flush (`ignoreBackoff: true`) replays immediately.
    await store.flush(async (item) => {
      sent.push(item);
      return { status: 'ok', confirmedSeq: item.readSeq };
    }, { now: 2_000 });
    expect(sent).toHaveLength(2);

    await store.flush(async (item) => {
      sent.push(item);
      return { status: 'ok', confirmedSeq: item.readSeq };
    }, { now: 2_000, ignoreBackoff: true });
    expect(sent).toHaveLength(3);
    expect(sent[2]).toMatchObject({
      roomId: 'room-1',
      readSeq: '25',
      operationId: chatReadOperationId('room-1', null, '25'),
    });
    expect(store.hasPending('room-1')).toBe(false);
  });
});

it.each(['ok', 'retry', 'permanent'] as const)('uses one coalesced recovery signal only after an in-flight mention fails transiently (%s)', async result => {
  const store = createOptimisticMentionReadStore({ current: () => 'owner', isCurrent: owner => owner === 'owner' });
  store.acknowledge('room', ['mention'], () => 'operation-id');
  let finish!: (value: typeof result) => void;
  const sendBatch = vi.fn<(batch: MentionReadBatch) => Promise<'ok' | 'retry' | 'permanent'>>()
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue('retry');
  const first = store.flush('room', sendBatch);
  await store.flush('room', sendBatch, { retryInFlight: true });
  await store.flush('room', sendBatch, { retryInFlight: true });
  expect(sendBatch).toHaveBeenCalledTimes(1);
  finish(result);
  await first;
  expect(sendBatch).toHaveBeenCalledTimes(result === 'retry' ? 2 : 1);
  if (result === 'retry') expect(sendBatch.mock.calls[1]).toEqual(sendBatch.mock.calls[0]);
  expect(store.hasPending('room')).toBe(result === 'retry');
});

describe('createOptimisticMentionReadStore', () => {
  it('hides mentions at 0ms, preserves operationId across transient reconnect replay, and reverts permanent failures', async () => {
    let owner = 'acct-1';
    const store = createOptimisticMentionReadStore({
      current: () => owner,
      isCurrent: (candidate) => candidate === owner,
    });
    let opCounter = 0;
    const makeOp = () => `op-${++opCounter}`;

    const serverMentions = [
      { messageId: 'm1', text: 'first' },
      { messageId: 'm2', text: 'second' },
    ];

    expect(store.acknowledge('room-1', ['m1'], makeOp)).toBe(true);
    expect(store.filterUnread('room-1', serverMentions).map((m) => m.messageId)).toEqual(['m2']);
    expect(store.hasPending('room-1')).toBe(true);

    // Transient failure keeps mention hidden and retains the exact same operationId for replay.
    const seenOps: MentionReadBatch[] = [];
    const transientOutcome = await store.flush('room-1', async (batch) => {
      seenOps.push(batch);
      return 'retry';
    });
    expect(transientOutcome).toEqual({ progressed: false, permanentFailure: false });
    expect(store.hasPending('room-1')).toBe(true);
    expect(store.hasPermanentFailure('room-1')).toBe(false);
    expect(store.filterUnread('room-1', serverMentions).map((m) => m.messageId)).toEqual(['m2']);

    // Stale reload while still pending must never resurrect m1.
    const vDuringPending = store.getVersion();
    store.reconcile('room-1', serverMentions, vDuringPending);
    expect(store.filterUnread('room-1', serverMentions).map((m) => m.messageId)).toEqual(['m2']);

    // Reconnect flush succeeds with the exact same operationId.
    const okOutcome = await store.flush('room-1', async (batch) => {
      seenOps.push(batch);
      return 'ok';
    });
    expect(okOutcome).toEqual({ progressed: true, permanentFailure: false });
    expect(seenOps).toHaveLength(2);
    expect(seenOps[1]!.operationId).toBe(seenOps[0]!.operationId);

    // Stale reload started before confirmation still keeps m1 hidden; fresh reload started after prunes it.
    store.reconcile('room-1', serverMentions, vDuringPending);
    expect(store.filterUnread('room-1', serverMentions).map((m) => m.messageId)).toEqual(['m2']);
    store.reconcile('room-1', serverMentions, store.getVersion());
    expect(store.filterUnread('room-1', serverMentions).map((m) => m.messageId)).toEqual(['m1', 'm2']);

    // Permanent rejection reverts m2 back to visible and allows explicit manual retry with same operationId.
    store.acknowledge('room-1', ['m2'], makeOp);
    const permanentBatches: MentionReadBatch[] = [];
    const permOutcome = await store.flush('room-1', async (batch) => {
      permanentBatches.push(batch);
      return 'permanent';
    });
    expect(permOutcome).toEqual({ progressed: false, permanentFailure: true });
    expect(store.hasPermanentFailure('room-1')).toBe(true);
    expect(store.filterUnread('room-1', serverMentions).map((m) => m.messageId)).toEqual(['m1', 'm2']);

    const retryOutcome = await store.flush('room-1', async (batch) => {
      permanentBatches.push(batch);
      return 'ok';
    }, { includeFailed: true });
    expect(retryOutcome).toEqual({ progressed: true, permanentFailure: false });
    expect(permanentBatches).toHaveLength(2);
    expect(permanentBatches[1]!.operationId).toBe(permanentBatches[0]!.operationId);

    // Account switch drops all pending mentions immediately.
    store.acknowledge('room-1', ['m1'], makeOp);
    owner = 'acct-2';
    expect(store.hasPending('room-1')).toBe(false);
    expect(store.filterUnread('room-1', serverMentions)).toBe(serverMentions);
  });

  it('splits >100 mention acknowledgements into 100-item chunks', async () => {
    const store = createOptimisticMentionReadStore({ current: () => 'u1', isCurrent: () => true });
    const ids = Array.from({ length: 205 }, (_, i) => `m-${i}`);
    let counter = 0;
    store.acknowledge('room-big', ids, () => `batch-${++counter}`);
    const batchSizes: number[] = [];
    await store.flush('room-big', async (batch) => {
      batchSizes.push(batch.readIds.length);
      return 'ok';
    });
    expect(batchSizes).toEqual([100, 100, 5]);
  });
});

describe('Device-Link remote attention suppression & pending read queue', () => {
  it('enforces passive vs explicit clearing rules and suppresses only matching stale replays', () => {
    const completed = { phase: 'completed' as const, attention: true, completionToken: 'tok-1', compactDetail: 'Done' };
    const errored = { phase: 'error' as const, attention: true, completionToken: 'err-1', compactDetail: 'Boom' };
    const running = { phase: 'running' as const, attention: false, compactDetail: 'Working' };
    const waiting = { phase: 'needs-interaction' as const, attention: true, compactDetail: 'Approve' };

    expect(canOptimisticallyClearRemoteActivity(completed, 'passive')).toBe(true);
    expect(canOptimisticallyClearRemoteActivity(errored, 'passive')).toBe(false);
    expect(canOptimisticallyClearRemoteActivity(errored, 'explicit')).toBe(true);
    expect(canOptimisticallyClearRemoteActivity(running, 'explicit')).toBe(false);
    expect(canOptimisticallyClearRemoteActivity(waiting, 'explicit')).toBe(false);

    const suppression = createRemoteAttentionSuppression(completed, 'passive')!;
    expect(suppression).not.toBeNull();
    // Same token suppresses even if compactDetail updated asynchronously.
    expect(isRemoteActivitySuppressed({ ...completed, compactDetail: 'Updated summary' }, suppression)).toBe(true);
    // Different token, different phase, or attention=false breaks suppression immediately.
    expect(isRemoteActivitySuppressed({ ...completed, completionToken: 'tok-2' }, suppression)).toBe(false);
    expect(isRemoteActivitySuppressed({ ...errored, completionToken: 'tok-1' }, suppression)).toBe(false);
    expect(isRemoteActivitySuppressed({ ...completed, attention: false }, suppression)).toBe(false);

    // Legacy host without completionToken falls back to compactDetail equality.
    const legacySuppression = createRemoteAttentionSuppression(
      { phase: 'completed', attention: true, compactDetail: 'Finished' },
      'explicit',
    )!;
    expect(isRemoteActivitySuppressed({ phase: 'completed', attention: true, compactDetail: 'Finished' }, legacySuppression)).toBe(true);
    expect(isRemoteActivitySuppressed({ phase: 'completed', attention: true, compactDetail: 'New finished' }, legacySuppression)).toBe(false);
  });

  it('queues remote attention & schedule run reads, reconciles authoritative unread sets, and cancels on superseding turn', () => {
    let owner = 'acct-1';
    const queue = createPendingRemoteReadQueue({
      current: () => owner,
      isCurrent: (candidate) => candidate === owner,
    });
    const listener = vi.fn();
    const unsub = queue.subscribe(listener);

    queue.enqueueAttention('dev-1', 'sess-1', 'passive', 1);
    queue.enqueueAttention('dev-1', 'sess-1', 'explicit', 1);
    expect(queue.getPendingAttention('dev-1')).toEqual([
      expect.objectContaining({ deviceId: 'dev-1', sessionId: 'sess-1', intent: 'explicit', incomingEpoch: 1 }),
    ]);
    // A newer incoming epoch must not inherit explicit intent from an older epoch.
    queue.enqueueAttention('dev-1', 'sess-1', 'passive', 2);
    expect(queue.getPendingAttention('dev-1')).toEqual([
      expect.objectContaining({ deviceId: 'dev-1', sessionId: 'sess-1', intent: 'passive', incomingEpoch: 2 }),
    ]);
    queue.enqueueAttention('dev-1', 'sess-1', 'explicit', 1);

    queue.markScheduleRunsRead('dev-1', 'sess-1', ['run-1', 'run-2'], {
      pendingReplay: true,
      needsIndexScan: true,
      incomingEpoch: 1,
    });
    expect([...queue.getOptimisticallyReadRunIds('dev-1')]).toEqual(['run-1', 'run-2']);
    expect(queue.hasPendingForDevice('dev-1')).toBe(true);

    // Confirm run-1, revert run-2 on permanent failure.
    queue.confirmScheduleRunRead('dev-1', 'run-1');
    queue.revertScheduleRunRead('dev-1', 'run-2');
    expect([...queue.getOptimisticallyReadRunIds('dev-1')]).toEqual(['run-1']);
    expect(queue.getPendingScheduleReads('dev-1')).toEqual([
      { deviceId: 'dev-1', sessionId: 'sess-1', runIds: [], needsIndexScan: true, incomingEpoch: 1 },
    ]);

    // Authoritative index no longer lists run-1 -> prunes confirmed run-1 cleanly.
    queue.reconcileDeviceUnreadRuns('dev-1', new Set(['run-3']));
    expect([...queue.getOptimisticallyReadRunIds('dev-1')]).toEqual([]);

    // New incoming turn supersedes pending attention & offline index-scan replays.
    queue.noteSessionSuperseded('dev-1', 'sess-1');
    expect(queue.getPendingAttention('dev-1')).toEqual([]);
    expect(queue.getPendingScheduleReads('dev-1')).toEqual([]);
    expect(queue.hasPendingForDevice('dev-1')).toBe(false);
    expect(listener).toHaveBeenCalled();

    // Account switch isolates queued items.
    queue.enqueueAttention('dev-1', 'sess-2', 'explicit', 2);
    owner = 'acct-2';
    expect(queue.hasPendingForDevice('dev-1')).toBe(false);
    unsub();
  });

  it('prunes permanent mention failures on re-acknowledge/reconcile and preserves in-flight batch order on concurrent retry', async () => {
    const store = createOptimisticMentionReadStore({
      current: () => 'acct-1',
      isCurrent: () => true,
    });
    let seq = 0;
    store.acknowledge('room-1', ['m1'], () => `op-${++seq}`);
    const first = await store.flush('room-1', async () => 'permanent');
    expect(first.permanentFailure).toBe(true);
    expect(store.hasPermanentFailure('room-1')).toBe(true);

    // Reconcile drops permanent failure when server confirms m1 was already read elsewhere.
    store.reconcile('room-1', [{ messageId: 'm2' }]);
    expect(store.hasPermanentFailure('room-1')).toBe(false);

    // Concurrent includeFailed retry while another batch is in flight must never corrupt index 0.
    store.acknowledge('room-1', ['m2'], () => `op-${++seq}`);
    await store.flush('room-1', async () => 'permanent');
    expect(store.hasPermanentFailure('room-1')).toBe(true);

    store.acknowledge('room-1', ['m3'], () => `op-${++seq}`);
    const sent: string[][] = [];
    let finishM3!: () => void;
    const inFlightFlush = store.flush('room-1', async (batch) => {
      sent.push(batch.readIds);
      if (batch.readIds[0] === 'm3') {
        await new Promise<void>((resolve) => { finishM3 = resolve; });
      }
      return 'ok';
    });
    // Trigger includeFailed while m3 is in flight -> m2 queues behind m3 and both deliver in order.
    await store.flush('room-1', async () => 'ok', { includeFailed: true });
    finishM3();
    await inFlightFlush;
    expect(sent).toEqual([['m3'], ['m2']]);
    expect(store.hasPending('room-1')).toBe(false);
    expect(store.hasPermanentFailure('room-1')).toBe(false);
  });
});
