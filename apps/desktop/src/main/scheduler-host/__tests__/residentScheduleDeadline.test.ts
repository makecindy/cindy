import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveResidentConfig, type Schedule } from '@cindy/maker-scheduler';
import { ResidentSupervisor } from '../resident-supervisor';
import type { ResidentLeaseStore } from '../resident-lease-store';

afterEach(() => vi.useRealTimers());

function setup(expireAt?: number, overrides: Partial<ConstructorParameters<typeof ResidentSupervisor>[0]> = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  const admissions: Array<{ signal: AbortSignal; resolve: () => void }> = [];
  const supervisor = new ResidentSupervisor({
    leaseStore: { list: async () => [], read: async () => null, takeover: async () => null } as unknown as ResidentLeaseStore,
    callCapability: async () => null,
    admitGeneration: async (_schedule, signal) => {
      await new Promise<void>(resolve => admissions.push({ signal, resolve }));
      return null;
    },
    ...overrides,
  });
  const schedule = { id: 'deadline', name: 'resident', workingDir: '/repo', scriptConfig: { command: 'node app.js' }, expireAt } as Schedule;
  const ensure = (value: Schedule) => supervisor.ensure({ schedule: value, config: resolveResidentConfig(value.residentConfig), signal: new AbortController().signal });
  return { supervisor, schedule, ensure, admissions };
}

async function startPending(h: ReturnType<typeof setup>) {
  const result = h.ensure(h.schedule).catch(error => error);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.admissions).toHaveLength(1);
  return result;
}

describe('resident startup schedule deadline', () => {
  it.each(['sweep', 'admission'] as const)('returns promptly on caller abort during %s', async phase => {
    let finishSweep!: () => void;
    const takeover = vi.fn(async () => null);
    const h = setup(undefined, { leaseStore: {
      list: phase === 'sweep' ? () => new Promise(resolve => { finishSweep = () => resolve([]); }) : async () => [],
      read: async () => null, takeover,
    } as unknown as ResidentLeaseStore });
    const controller = new AbortController();
    try {
      let outcome = 'pending';
      void h.supervisor.ensure({ schedule: h.schedule, config: resolveResidentConfig(h.schedule.residentConfig), signal: controller.signal })
        .catch(error => { outcome = error.name; });
      await vi.advanceTimersByTimeAsync(0);
      if (phase === 'admission') expect(h.admissions).toHaveLength(1);
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(outcome).toBe('AbortError');
      finishSweep?.();
      h.admissions[0]?.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(takeover).not.toHaveBeenCalled();
    } finally { finishSweep?.(); for (const admission of h.admissions) admission.resolve(); h.supervisor.dispose(); }
  });

  it('does not finish release or allow another start while takeover is pending behind an exited executor', async () => {
    let finishTakeover!: () => void;
    let row: { scheduleId: string; generation: number; state: string; pid: null; startedAt: null; restartCount: number; restartTimestamps: number[] } | null = null;
    const takeover = vi.fn(() => new Promise<typeof row>(resolve => { finishTakeover = () => {
      row = { scheduleId: 'deadline', generation: 2, state: 'starting', pid: null, startedAt: null, restartCount: 0, restartTimestamps: [] };
      resolve(row);
    }; }));
    const createExecutor = vi.fn();
    const h = setup(undefined, { leaseStore: {
      list: async () => [], read: async () => row, takeover,
      update: async (_id: string, generation: number, patch: object) => { if (row?.generation !== generation) return false; Object.assign(row, patch); return true; },
    } as unknown as ResidentLeaseStore, createExecutor });
    try {
      const first = h.ensure(h.schedule).catch(error => error);
      await vi.advanceTimersByTimeAsync(0);
      const internals = h.supervisor as unknown as { instances: Map<string, { executor: unknown }> };
      internals.instances.get(h.schedule.id)!.executor = { hasExited: true, stderrTail: '', kill: () => {} };
      h.admissions[0]!.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(takeover).toHaveBeenCalledTimes(1);
      const release = h.supervisor.release({ schedule: h.schedule, signal: new AbortController().signal }).catch(error => error);
      await vi.advanceTimersByTimeAsync(2_001);
      expect((await release).code).toBe('RESIDENT_STOP_UNCONFIRMED');
      expect((await h.ensure(h.schedule).catch(error => error)).code).toBe('RESIDENT_STOP_UNCONFIRMED');
      finishTakeover();
      await vi.advanceTimersByTimeAsync(0);
      await first;
      expect(createExecutor).not.toHaveBeenCalled();
      expect(row).toMatchObject({ state: 'stopped' });
    } finally { finishTakeover?.(); for (const admission of h.admissions) admission.resolve(); h.supervisor.dispose(); }
  });
  it('expires during a stalled orphan sweep using the updated deadline', async () => {
    let finishSweep!: () => void;
    const takeover = vi.fn(async () => null);
    const h = setup(15_000, { leaseStore: {
      list: () => new Promise(resolve => { finishSweep = () => resolve([]); }),
      read: async () => null, takeover,
    } as unknown as ResidentLeaseStore });
    try {
      let outcome = 'pending';
      void h.ensure(h.schedule).catch(error => { outcome = error.name; });
      await vi.advanceTimersByTimeAsync(0);
      h.supervisor.refreshSchedule({ ...h.schedule, expireAt: 10_500 });
      await vi.advanceTimersByTimeAsync(500);
      await vi.advanceTimersByTimeAsync(0);
      expect(outcome).toBe('AbortError');
      finishSweep();
      await vi.advanceTimersByTimeAsync(0);
      expect(takeover).not.toHaveBeenCalled();
    } finally { finishSweep?.(); h.supervisor.dispose(); }
  });

  it('starts a replacement while an expired admission ignores abort and fences its late result', async () => {
    const takeover = vi.fn(async () => null);
    const h = setup(10_500, { leaseStore: { list: async () => [], read: async () => null, takeover } as unknown as ResidentLeaseStore });
    try {
      const first = h.ensure(h.schedule).catch(error => error);
      await vi.advanceTimersByTimeAsync(500);
      expect((await first).name).toBe('AbortError');
      const second = h.ensure({ ...h.schedule, expireAt: 20_000 }).catch(error => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.admissions).toHaveLength(2);
      h.admissions[0]!.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(takeover).not.toHaveBeenCalled();
      expect(h.admissions[1]!.signal.aborted).toBe(false);
      h.admissions[1]!.resolve();
      await second;
      expect(takeover).toHaveBeenCalledTimes(1);
    } finally { for (const admission of h.admissions) admission.resolve(); h.supervisor.dispose(); }
  });

  it('fails closed while an expired lease takeover is still pending', async () => {
    let finishTakeover!: () => void;
    const takeover = vi.fn(() => new Promise<null>(resolve => { finishTakeover = () => resolve(null); }));
    const h = setup(10_500, {
      leaseStore: { list: async () => [], read: async () => null, takeover } as unknown as ResidentLeaseStore,
      admitGeneration: async () => null,
    });
    try {
      const first = h.ensure(h.schedule).catch(error => error);
      await vi.advanceTimersByTimeAsync(500);
      expect((await first).name).toBe('AbortError');
      const second = await h.ensure({ ...h.schedule, expireAt: 20_000 }).catch(error => error);
      expect(second.code).toBe('RESIDENT_STOP_UNCONFIRMED');
      expect(takeover).toHaveBeenCalledTimes(1);
      finishTakeover();
      await vi.advanceTimersByTimeAsync(0);
    } finally { finishTakeover?.(); h.supervisor.dispose(); }
  });

  it('does not log an expired automatic restart as a restart failure', async () => {
    const warn = vi.fn();
    const h = setup(undefined, { logger: { warn } });
    try {
      const first = h.ensure(h.schedule).catch(error => error);
      await vi.advanceTimersByTimeAsync(0);
      h.admissions[0]!.resolve();
      await first;
      const internals = h.supervisor as unknown as { instances: Map<string, { desired: boolean; schedule: Schedule }>; scheduleRestart(inst: unknown, reason: string): void };
      const inst = internals.instances.get(h.schedule.id)!;
      inst.desired = true;
      inst.schedule = { ...h.schedule, expireAt: 10_500 };
      internals.scheduleRestart(inst, 'test');
      await vi.advanceTimersByTimeAsync(1_500);
      expect(warn.mock.calls.some(call => String(call[0]).includes('restart failed'))).toBe(false);
    } finally { for (const admission of h.admissions) admission.resolve(); h.supervisor.dispose(); }
  });
  it('reschedules an extended deadline and expires at the new time', async () => {
    const h = setup(11_000);
    try {
      const result = startPending(h);
      await vi.advanceTimersByTimeAsync(0);
      h.supervisor.refreshSchedule({ ...h.schedule, expireAt: 12_000 });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.admissions[0]!.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.admissions[0]!.signal.aborted).toBe(true);
      expect((await result).name).toBe('AbortError');
    } finally { h.admissions[0]?.resolve(); h.supervisor.dispose(); }
  });

  it('removes a deadline through instanceFor', async () => {
    const h = setup(11_000);
    try {
      const result = startPending(h);
      await vi.advanceTimersByTimeAsync(0);
      const second = h.ensure({ ...h.schedule, expireAt: undefined }).catch(error => error);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(h.admissions[0]!.signal.aborted).toBe(false);
      h.supervisor.dispose();
      h.admissions[0]!.resolve();
      await Promise.all([result, second]);
    } finally { h.admissions[0]?.resolve(); h.supervisor.dispose(); }
  });

  it.each([undefined, 15_000])('adds or shortens a deadline from %s', async initial => {
    const h = setup(initial);
    try {
      const result = startPending(h);
      await vi.advanceTimersByTimeAsync(0);
      h.supervisor.refreshSchedule({ ...h.schedule, expireAt: 10_500 });
      await vi.advanceTimersByTimeAsync(499);
      expect(h.admissions[0]!.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.admissions[0]!.signal.aborted).toBe(true);
      expect((await result).name).toBe('AbortError');
    } finally { h.admissions[0]?.resolve(); h.supervisor.dispose(); }
  });

  it('expires immediately for an already elapsed deadline', async () => {
    const h = setup();
    try {
      const result = startPending(h);
      await vi.advanceTimersByTimeAsync(0);
      h.supervisor.refreshSchedule({ ...h.schedule, expireAt: 9_999 });
      expect(h.admissions[0]!.signal.aborted).toBe(true);
      expect((await result).name).toBe('AbortError');
    } finally { h.admissions[0]?.resolve(); h.supervisor.dispose(); }
  });

  it('ignores a late callback after the deadline is replaced or cleared', async () => {
    const h = setup(11_000);
    const original = globalThis.setTimeout;
    let late: (() => void) | undefined;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, delay?: number, ...args: unknown[]) => {
      if (delay === 1_000) late = callback;
      return original(callback, delay, ...args);
    }) as typeof setTimeout);
    try {
      const result = startPending(h);
      await vi.advanceTimersByTimeAsync(0);
      expect(late).toBeDefined();
      h.supervisor.refreshSchedule({ ...h.schedule, expireAt: 12_000 });
      vi.setSystemTime(11_000);
      late!();
      expect(h.admissions[0]!.signal.aborted).toBe(false);
      h.admissions[0]!.resolve();
      await result;
      const replacement = h.ensure({ ...h.schedule, expireAt: 13_000 }).catch(error => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.admissions).toHaveLength(2);
      late!();
      expect(h.admissions[1]!.signal.aborted).toBe(false);
      h.supervisor.dispose();
      h.admissions[1]!.resolve();
      await replacement;
    } finally { spy.mockRestore(); for (const admission of h.admissions) admission.resolve(); h.supervisor.dispose(); }
  });
});
