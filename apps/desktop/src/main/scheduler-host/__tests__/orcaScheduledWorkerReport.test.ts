import type { Schedule } from '@cindy/maker-scheduler';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { orcaScheduledReportObserver } from '../../maker-ipc/orcaScheduledReportObserver';
import { observeScheduledWorkerRun } from '../orcaScheduledWorkerReport.desktop';

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  owner: vi.fn(),
  pending: vi.fn(),
  rows: vi.fn(),
}));

vi.mock('../../maker-ipc/register', () => ({
  dispatchInterAgentMessage: mocks.dispatch,
  isScheduledWorkerReportBlocked: mocks.pending,
}));
vi.mock('../../appSessionState', () => ({ isAppSessionBoundaryPending: () => false }));
vi.mock('../../localDb/client/current', () => ({ getCurrentDbClientSnapshot: mocks.owner }));

const target = { workerId: 'worker', leadSessionId: 'lead', teamId: 'team' };
const schedule = { name: 'Review review', targetSessionId: 'worker-task' } as Schedule;
const result = { id: 'run', sessionId: 'worker-task', resultText: 'Fixture conclusion' };

beforeEach(() => {
  vi.resetAllMocks();
  const query = { from: () => query, innerJoin: () => query, where: () => query, limit: mocks.rows };
  mocks.owner.mockReturnValue({ client: { drizzle: { select: () => query } } });
  mocks.rows.mockResolvedValue([target]);
  mocks.dispatch.mockResolvedValue({ ok: true });
  mocks.pending.mockReturnValue(false);
});

describe('scheduled Worker report', () => {
  it('routes the successful result once through the silent Lead queue', async () => {
    const observer = await observeScheduledWorkerRun(schedule, result.id);
    expect(observer).toBeDefined();
    observer?.completed(result);
    observer?.completed(result);
    expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      targetSessionId: 'lead',
      source: 'worker',
      workerId: 'worker',
      reportClientId: 'schedule-worker-report:run',
      rawContent: expect.stringMatching(/^【定时任务：Review review】.*\n\nFixture conclusion$/),
      delivery: 'queue',
      silent: true,
    }));
    const [{ queueNoticeIfCurrent, verifyQueueNotice }] = mocks.dispatch.mock.calls[0];
    expect(queueNoticeIfCurrent()).toBe(true);
    expect(await verifyQueueNotice()).toBe(true);
    mocks.rows.mockResolvedValue([{ ...target, teamId: 'another-team' }]);
    expect(await verifyQueueNotice()).toBe(false);
    mocks.pending.mockReturnValue(true);
    expect(queueNoticeIfCurrent()).toBe(false);
  });

  it('does not route a result from an unlinked task or a changed account', async () => {
    mocks.rows.mockResolvedValueOnce([]);
    expect(await observeScheduledWorkerRun(schedule, result.id)).toBeUndefined();
    const observer = await observeScheduledWorkerRun(schedule, result.id);
    mocks.owner.mockReturnValue(undefined);
    observer?.completed(result);
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it('leaves existing automatic reports alone', async () => {
    const observer = await observeScheduledWorkerRun(schedule, result.id);
    mocks.pending.mockReturnValue(true);
    observer?.completed(result);
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it.each(['in flight', 'accepted', 'rejected'] as const)('handles a separate report that is %s', async (mode) => {
    const observer = await observeScheduledWorkerRun(schedule, result.id);
    const finish = orcaScheduledReportObserver.begin(target);
    expect(finish).toBeDefined();
    if (mode === 'accepted') finish?.({ ok: true, mode: 'queued' } as never);
    if (mode === 'rejected') finish?.({ ok: false, dispatchOutcome: { kind: 'host-send', code: 'SEND_FAILED' } } as never);
    observer?.completed(result);
    expect(mocks.dispatch).toHaveBeenCalledTimes(mode === 'rejected' ? 1 : 0);
    expect(orcaScheduledReportObserver.begin(target)).toBeUndefined();
  });
});
