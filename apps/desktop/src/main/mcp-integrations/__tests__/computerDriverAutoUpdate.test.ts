import { describe, expect, it, vi } from 'vitest';
import type { ComputerDriverAutoUpdateOutcome } from '../computer.js';
import { startComputerDriverAutoUpdate } from '../computerDriverAutoUpdate.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function harness(outcomes: ComputerDriverAutoUpdateOutcome[]) {
  const timers: Array<{ run: () => void; delayMs: number }> = [];
  const skipChecks: boolean[] = [];
  const attempt = vi.fn(async ({ shouldSkip }: { shouldSkip(version: string): boolean }): Promise<ComputerDriverAutoUpdateOutcome> => {
    skipChecks.push(shouldSkip('0.7.0'));
    return outcomes.shift() ?? { kind: 'current', version: '0.7.0' };
  });
  const onUpdated = vi.fn();
  const scheduler = startComputerDriverAutoUpdate({
    attempt,
    onUpdated,
    random: () => 0,
    setTimer: (run, delayMs) => {
      timers.push({ run, delayMs });
      return timers.length;
    },
    clearTimer: vi.fn(),
  });
  const fire = async () => {
    const scheduled = timers.length;
    timers.at(-1)!.run();
    for (let turn = 0; turn < 10 && timers.length === scheduled; turn += 1) await Promise.resolve();
    expect(timers).toHaveLength(scheduled + 1);
  };
  return { timers, skipChecks, attempt, onUpdated, scheduler, fire };
}

describe('computer driver auto-update scheduler', () => {
  it('paces the next attempt by what the previous one found', async () => {
    const record = { fromVersion: '0.5.8', version: '0.7.0', at: 1, permissionsNeedAttention: false };
    const { timers, onUpdated, fire } = harness([
      { kind: 'busy' },
      { kind: 'check-failed', message: 'offline' },
      { kind: 'updated', record },
    ]);
    expect(timers.map((timer) => timer.delayMs)).toEqual([5 * MINUTE]);
    await fire();
    await fire();
    await fire();
    expect(timers.map((timer) => timer.delayMs)).toEqual([5 * MINUTE, 15 * MINUTE, HOUR, 6 * HOUR]);
    expect(onUpdated).toHaveBeenCalledExactlyOnceWith(record);
  });

  it('gives up on a version after two failed installs in this run', async () => {
    const failed = { kind: 'install-failed', version: '0.7.0', message: 'exit 1' } as const;
    const { skipChecks, fire } = harness([failed, failed]);
    await fire();
    await fire();
    await fire();
    expect(skipChecks).toEqual([false, false, true]);
  });

  it('ignores an attempt that settles after stop', async () => {
    const { timers, onUpdated, scheduler, attempt } = harness([]);
    let finish!: (outcome: ComputerDriverAutoUpdateOutcome) => void;
    attempt.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    timers[0].run();
    scheduler.stop();
    finish({ kind: 'updated', record: { fromVersion: '0.5.8', version: '0.7.0', at: 1, permissionsNeedAttention: true } });
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(onUpdated).not.toHaveBeenCalled();
    expect(timers).toHaveLength(1);
  });
});
