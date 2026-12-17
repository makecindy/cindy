import { describe, expect, it, vi } from 'vitest';
import { createRecoveryDiagnostics, settleMeasuredSnapshot } from '../device-link/recoveryDiagnostics';
import { classifySnapshotBatchFailure } from '../device-link/rehydrate';
import {
  runSessionPendingInteractionsSnapshotSingleFlight,
  runSessionProjectionSnapshotSingleFlight,
} from '../device-link/sessionSnapshotSingleFlight';

describe('mobile recovery diagnostics', () => {
  it('correlates peer phases from foreground without emitting device IDs or content', () => {
    let now = 100;
    const emit = vi.fn();
    const diagnostics = createRecoveryDiagnostics(emit, () => 7, () => now);
    diagnostics.foreground();
    now = 200;
    const a = diagnostics.capture('private-device-a', 7);
    const b = diagnostics.capture('private-device-b', 7);
    now = 600;
    a('subscription', 'applied', 2);
    now = 900;
    b('history', 'failed');
    expect(emit.mock.calls.map(([event]) => event)).toEqual([
      { generation: 1, connection: 7, peer: 1, operation: 1, phase: 'subscription', outcome: 'applied', count: 2, elapsedMs: 400, foregroundElapsedMs: 500 },
      { generation: 1, connection: 7, peer: 2, operation: 2, phase: 'history', outcome: 'failed', errorCode: 'SYNC_FAILED', elapsedMs: 700, foregroundElapsedMs: 800 },
    ]);
    expect(JSON.stringify(emit.mock.calls)).not.toContain('private');
  });

  it('drops late observations from background, replaced connections and old foreground generations', () => {
    let epoch = 1;
    const emit = vi.fn();
    const diagnostics = createRecoveryDiagnostics(emit, () => epoch, () => 0);
    diagnostics.foreground();
    const old = diagnostics.capture('device', 1);
    diagnostics.background();
    old('history', 'applied');
    diagnostics.foreground();
    old('history', 'applied');
    const disconnected = diagnostics.capture('device', 1);
    epoch++;
    disconnected('history', 'applied');
    expect(emit).not.toHaveBeenCalled();
  });

  it('reports success only after a snapshot is accepted by the store', async () => {
    const report = vi.fn();
    await settleMeasuredSnapshot(Promise.resolve('content'), () => false, report);
    expect(report).toHaveBeenLastCalledWith('superseded');
    await settleMeasuredSnapshot(Promise.resolve('content'), () => true, report);
    expect(report).toHaveBeenLastCalledWith('applied');
    const error = Object.assign(new Error('private server response'), { code: 'PEER_RESET' });
    expect(await settleMeasuredSnapshot(Promise.reject(error), () => true, report))
      .toEqual({ status: 'rejected', reason: error });
    expect(report).toHaveBeenLastCalledWith('failed', 'SYNC_PEER_RESET');
    expect(JSON.stringify(report.mock.calls)).not.toContain('private');
  });

  it('reports recovery reads cancelled by a sharing detail sync as superseded and keeps them retryable', async () => {
    const report = vi.fn();
    const detailSync = new AbortController();
    const recoveryScope = { deviceId: 'device', sessionId: 'session', connectionEpoch: 1 };
    const detailScope = { ...recoveryScope, signal: detailSync.signal };
    const pendingSnapshot: unknown[] = [];
    const never = () => new Promise<never>(() => {});
    const apply = vi.fn(() => true);
    const recovery = Promise.all([
      settleMeasuredSnapshot(
        runSessionPendingInteractionsSnapshotSingleFlight(recoveryScope, pendingSnapshot, never),
        apply,
        (outcome, errorCode) => report('pending', outcome, errorCode),
      ),
      settleMeasuredSnapshot(
        runSessionProjectionSnapshotSingleFlight(recoveryScope, 3, never),
        apply,
        (outcome, errorCode) => report('projection', outcome, errorCode),
      ),
      settleMeasuredSnapshot(Promise.resolve(null), apply, (outcome, errorCode) => report('goal', outcome, errorCode)),
    ]);
    const detailReads = [
      runSessionPendingInteractionsSnapshotSingleFlight(detailScope, pendingSnapshot, never),
      runSessionProjectionSnapshotSingleFlight(detailScope, 3, never),
    ];
    detailSync.abort();
    await Promise.allSettled(detailReads);
    const settled = await recovery;
    expect(report.mock.calls).toEqual(expect.arrayContaining([
      ['pending', 'superseded', undefined],
      ['projection', 'superseded', undefined],
      ['goal', 'applied', undefined],
    ]));
    expect(report.mock.calls.some(([, outcome]) => outcome === 'failed')).toBe(false);
    expect(settled.map((result) => result.status)).toEqual(['rejected', 'rejected', 'fulfilled']);
    expect(classifySnapshotBatchFailure(settled)).toEqual({ kind: 'partial-transient' });
  });
});
