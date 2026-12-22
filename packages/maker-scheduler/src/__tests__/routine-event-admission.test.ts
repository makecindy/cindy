import { expect, it } from 'vitest';
import fc from 'fast-check';
import { RoutineEventAdmission, ROUTINE_EVENT_LIMITS as limits } from '../routine-event-admission.js';

it('enforces global frequency and pending limits across distinct authenticated sources', () => {
  const admission = new RoutineEventAdmission();
  const releases = Array.from({ length: limits.pendingGlobal }, (_, i) => admission.acquire(`source-${i}`, 1000));
  expect(() => admission.acquire('another', 1000)).toThrow('busy');
  releases.forEach((release) => release());
  for (let i = releases.length; i < limits.global; i++) admission.acquire(`source-${i}`, 1000)();
  expect(() => admission.acquire('another', 1000)).toThrow('rate limit');
  expect(() => admission.acquire('another', 1000 + limits.windowMs)()).not.toThrow();
});

it('keeps pending accounting exact under double release and recovers from a clock step back', () => {
  const admission = new RoutineEventAdmission();
  const first = admission.acquire('a', 1000);
  first();
  first();
  const held = Array.from({ length: limits.pendingGlobal }, (_, i) => admission.acquire(`h${i}`, 1000));
  expect(() => admission.acquire('another', 1000)).toThrow('busy');
  held.forEach((release) => release());

  for (let i = 0; i < limits.global; i++) admission.acquire(`s${i % 8}-${i}`, 10_000_000)();
  expect(() => admission.acquire('b', 10_000_000)).toThrow('rate limit');
  expect(() => admission.acquire('b', 1_000)()).not.toThrow();
});

it('admits exactly what the policy model admits under arbitrary sequences', () => {
  type Op =
    | { kind: 'acquire'; source: number }
    | { kind: 'release'; handle: number }
    | { kind: 'clock'; delta: number };
  const opArb: fc.Arbitrary<Op> = fc.oneof(
    { weight: 5, arbitrary: fc.record({ kind: fc.constant('acquire' as const), source: fc.nat(2) }) },
    { weight: 3, arbitrary: fc.record({ kind: fc.constant('release' as const), handle: fc.nat(40) }) },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant('clock' as const), delta: fc.constantFrom(1, 30_000, limits.windowMs, -5_000, -3_600_000) }) },
  );
  fc.assert(
    fc.property(fc.array(opArb, { maxLength: 300, size: 'max' }), (ops) => {
      const admission = new RoutineEventAdmission();
      let now = 10_000_000;
      const windows = new Map<string, { start: number; count: number }>();
      let global = { start: -Infinity, count: 0 };
      const handles: Array<{ source: string; release: () => void; live: boolean }> = [];
      const ended = (start: number) => now < start || now - start >= limits.windowMs;
      for (const op of ops) {
        if (op.kind === 'clock') {
          now += op.delta;
        } else if (op.kind === 'release') {
          const handle = handles[op.handle % Math.max(1, handles.length)];
          if (!handle) continue;
          handle.release();
          handle.live = false;
        } else {
          const source = `s${op.source}`;
          for (const [id, window] of windows) if (ended(window.start)) windows.delete(id);
          if (ended(global.start)) global = { start: now, count: 0 };
          const window = windows.get(source) ?? { start: now, count: 0 };
          const live = handles.filter((h) => h.live);
          const expected = window.count >= limits.perSource || global.count >= limits.global
            ? 'rate limit'
            : live.filter((h) => h.source === source).length >= limits.pendingPerSource || live.length >= limits.pendingGlobal
              ? 'busy'
              : 'ok';
          let actual: string;
          try {
            handles.push({ source, release: admission.acquire(source, now), live: true });
            actual = 'ok';
          } catch (error) {
            actual = String(error).includes('rate limit') ? 'rate limit' : 'busy';
          }
          expect(actual).toBe(expected);
          if (expected === 'ok') {
            window.count += 1;
            global.count += 1;
            windows.set(source, window);
          }
        }
      }
    }),
    { seed: Number(process.env.INVARIANT_SEED ?? 0x4c20), numRuns: Number(process.env.INVARIANT_RUNS ?? 200) },
  );
});
