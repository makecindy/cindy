import { describe, expect, it, vi } from 'vitest';
import { createOrcaScheduledReportObserver, observeWorkerReportDelivery } from '../orcaScheduledReportObserver';
import type { DispatchOrcaInterAgentMessageResult } from '../orcaInterAgentDispatcher';

const target = { workerId: 'worker', leadSessionId: 'lead' };
const accepted = { ok: true, mode: 'queued' } as DispatchOrcaInterAgentMessageResult;
const rejected = { ok: false, dispatchOutcome: { kind: 'host-send', code: 'SEND_FAILED' } } as DispatchOrcaInterAgentMessageResult;
const unknown = { ok: false, dispatchOutcome: { kind: 'host-send', code: 'DELIVERY_UNKNOWN' } } as DispatchOrcaInterAgentMessageResult;

describe('scheduled Worker report observation', () => {
  it('keeps in-flight and accepted deliveries for the same active run', () => {
    const observer = createOrcaScheduledReportObserver();
    const run = observer.watch('run', target);
    expect(run.hasReport()).toBe(false);
    const finish = observer.begin(target);
    expect(run.hasReport()).toBe(true);
    finish?.(accepted);
    expect(run.hasReport()).toBe(true);
  });

  it('forgets rejected deliveries and retains unknown outcomes', () => {
    const observer = createOrcaScheduledReportObserver();
    const run = observer.watch('run', target);
    observer.begin(target)?.(rejected);
    expect(run.hasReport()).toBe(false);
    observer.begin(target)?.(unknown);
    expect(run.hasReport()).toBe(true);
  });

  it('ignores other Workers, other Leads and deliveries outside the run', () => {
    const observer = createOrcaScheduledReportObserver();
    expect(observer.begin(target)).toBeUndefined();
    const run = observer.watch('run', target);
    expect(observer.begin({ ...target, workerId: 'other' })).toBeUndefined();
    expect(observer.begin({ ...target, leadSessionId: 'other' })).toBeUndefined();
    const finish = observer.begin(target);
    run.dispose();
    expect(observer.begin(target)).toBeUndefined();
    const next = observer.watch('next', target);
    finish?.(accepted);
    expect(next.hasReport()).toBe(false);
  });

  it('keeps the original delivery result when recording throws', async () => {
    const log = { warn: vi.fn() };
    const error = new Error('record unavailable');
    const dispatch = vi.fn(async () => accepted);
    await expect(observeWorkerReportDelivery(() => { throw error; }, dispatch, log)).resolves.toBe(accepted);
    await expect(observeWorkerReportDelivery(() => () => { throw error; }, dispatch, log)).resolves.toBe(accepted);
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it('preserves the dispatch error and marks its result unknown', async () => {
    const observer = createOrcaScheduledReportObserver();
    const run = observer.watch('run', target);
    const error = new Error('dispatch unavailable');
    await expect(observeWorkerReportDelivery(() => observer.begin(target), async () => { throw error; }, {
      warn: vi.fn(),
    })).rejects.toBe(error);
    expect(run.hasReport()).toBe(true);
  });
});
