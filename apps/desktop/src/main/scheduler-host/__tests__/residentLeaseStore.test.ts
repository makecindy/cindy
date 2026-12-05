import { describe, expect, it } from 'vitest';

import { DrizzleResidentLeaseStore } from '../resident-lease-store';

type Row = {
  scheduleId: string;
  generation: number;
  state: 'starting' | 'ready';
  pid: number | null;
  startedAt: number | null;
  lastActiveAt: number;
  restartCount: number;
  restartTimestamps: string;
  lastError: string | null;
  updatedAt: number;
};

function row(generation: number): Row {
  return {
    scheduleId: 'sched-lease',
    generation,
    state: 'ready',
    pid: 100 + generation,
    startedAt: 1_000,
    lastActiveAt: 2_000,
    restartCount: 1,
    restartTimestamps: '[1000]',
    lastError: null,
    updatedAt: 3_000,
  };
}

describe('DrizzleResidentLeaseStore takeover', () => {
  it('returns the generation written by this CAS instead of a later reread', async () => {
    // PR #15827 review (P1)：两个 supervisor 竞争 takeover 时，成功后重读可能
    // 读到对手刚写的新代次，双方就会拿同一代次通过后续检查。
    const rows = [row(5), row(7)];
    let reads = 0;
    const written: Array<Record<string, unknown>> = [];
    const chain = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              reads += 1;
              const next = rows.shift();
              return next ? [next] : [];
            },
          }),
        }),
      }),
      update: () => ({
        set: (value: Record<string, unknown>) => ({
          where: () => ({
            run: async () => {
              written.push(value);
              return { changes: 1 };
            },
          }),
        }),
      }),
    };
    const store = new DrizzleResidentLeaseStore(() => chain as never);

    const lease = await store.takeover('sched-lease', 10_000);

    expect(lease?.generation).toBe(6);
    expect(reads).toBe(1);
    expect(written[0]).toMatchObject({
      generation: 6,
      state: 'starting',
      pid: null,
      startedAt: null,
      lastActiveAt: 10_000,
    });
  });
});
