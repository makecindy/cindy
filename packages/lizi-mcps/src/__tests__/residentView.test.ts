import { describe, expect, it, vi } from 'vitest';

import type { SchedulerMcpDeps } from '../types.js';
import { compactSchedules } from '../scheduler/list.js';
import { buildResidentView } from '../scheduler/_shared.js';

const row = {
  id: 'sched-1',
  lifecycle: 'resident' as const,
  residentExecutor: { state: 'ready', startedAt: 111, restartCount: 3, pid: 4242 },
};

function depsWith(statusFor: SchedulerMcpDeps['residentExecutor'] extends infer T
  ? T extends { statusFor: infer F }
    ? F
    : never
  : never): SchedulerMcpDeps {
  return {
    getScheduler: () => {
      throw new Error('not used');
    },
    residentExecutor: { statusFor, restart: vi.fn() },
  } as unknown as SchedulerMcpDeps;
}

describe('resident executor view source', () => {
  it('prefers the live supervisor status for records read from this device', () => {
    const statusFor = vi.fn(() => ({ state: 'running', startedAt: 1, restartCount: 0, pid: 9 }));
    const view = buildResidentView(row, depsWith(statusFor), { local: true });
    expect(view).toMatchObject({ state: 'running', startedAt: 1 });
    expect(view).not.toHaveProperty('pid');
    expect(statusFor).toHaveBeenCalledWith('sched-1');
  });

  it('falls back to the record own executor status when the supervisor has no instance', () => {
    const statusFor = vi.fn(() => null);
    const view = buildResidentView(row, depsWith(statusFor), { local: true });
    expect(view).toMatchObject({ state: 'running', startedAt: 111, restartCount: 3 });
  });

  it('never asks the local supervisor about records returned by another device', () => {
    const statusFor = vi.fn(() => ({ state: 'running', startedAt: 1, restartCount: 0, pid: 9 }));
    const view = buildResidentView(row, depsWith(statusFor), { local: false });
    expect(view).toMatchObject({ state: 'running', startedAt: 111, restartCount: 3 });
    expect(statusFor).not.toHaveBeenCalled();
  });

  it('keeps the remote executor status through compact shaping', () => {
    const compacted = compactSchedules([row]) as Record<string, unknown>[];
    expect(compacted[0]).toMatchObject({ id: 'sched-1', residentExecutor: row.residentExecutor });
    const view = buildResidentView(
      compacted[0] as unknown as Parameters<typeof buildResidentView>[0],
      depsWith(vi.fn(() => null)),
      { local: false },
    );
    expect(view).toMatchObject({ state: 'running', restartCount: 3 });
  });
});
