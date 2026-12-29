import { describe, expect, it, vi } from 'vitest';
import { waitForMaintenanceRestartOutcome } from '../maintenanceRestartOutcome';

const unknown = () => new Error('Error invoking remote method: Error: [RESULT_UNKNOWN] answer never arrived');
const timeout = () => new Error('Error invoking remote method: Error: [CONNECTION_TIMEOUT] Host did not answer in time');

describe('waitForMaintenanceRestartOutcome', () => {
  it('re-asks after unknown or timed-out answers with a growing pause and returns the decided outcome', async () => {
    const read = vi.fn()
      .mockRejectedValueOnce(unknown())
      .mockRejectedValueOnce(timeout())
      .mockRejectedValueOnce(unknown())
      .mockResolvedValueOnce({ outcome: 'refused' });
    const pause = vi.fn(async () => {});
    await expect(waitForMaintenanceRestartOutcome(read, () => true, pause)).resolves.toBe('refused');
    expect(read).toHaveBeenCalledTimes(4);
    expect(pause.mock.calls).toEqual([[1_000], [2_000]]);
  });

  it('caps the pause so a Host that stays away is never asked in a tight loop', async () => {
    let calls = 0;
    const read = vi.fn(async () => {
      calls += 1;
      if (calls < 10) throw unknown();
      return { outcome: 'accepted' as const };
    });
    const pause = vi.fn(async (_ms: number) => {});
    await expect(waitForMaintenanceRestartOutcome(read, () => true, pause)).resolves.toBe('accepted');
    expect(pause.mock.calls.map(([ms]) => ms)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
  });

  it('gives up without a decision on any other error and never asks again', async () => {
    const read = vi.fn().mockRejectedValue(
      new Error('Error invoking remote method: Error: [PRECONDITION_FAILED] Workspace restart attempt unavailable'),
    );
    const pause = vi.fn(async () => {});
    await expect(waitForMaintenanceRestartOutcome(read, () => true, pause)).resolves.toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    expect(pause).not.toHaveBeenCalled();
  });

  it('stops asking and drops a late answer once the waiting page is gone', async () => {
    let alive = true;
    const answer = Promise.withResolvers<{ outcome: 'refused' }>();
    const read = vi.fn(() => answer.promise);
    const waiting = waitForMaintenanceRestartOutcome(read, () => alive, vi.fn(async () => {}));
    alive = false;
    answer.resolve({ outcome: 'refused' });
    await expect(waiting).resolves.toBeNull();

    const retired = vi.fn().mockRejectedValue(unknown());
    let stillAlive = true;
    const pause = vi.fn(async () => { stillAlive = false; });
    await expect(waitForMaintenanceRestartOutcome(retired, () => stillAlive, pause)).resolves.toBeNull();
    expect(retired).toHaveBeenCalledTimes(2);
  });
});
