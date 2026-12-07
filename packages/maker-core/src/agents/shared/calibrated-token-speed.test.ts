import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { CalibratedTokenSpeedMeter, estimateWordTokens, type SpeedDeltaKind } from './calibrated-token-speed.js';

type Op =
  | { op: 'start'; dt: number; kind: SpeedDeltaKind }
  | { op: 'delta'; dt: number; text: string; kind: SpeedDeltaKind }
  | { op: 'tokens'; dt: number; tokens: number; kind: SpeedDeltaKind }
  | { op: 'pause'; dt: number }
  | { op: 'settle'; dt: number; output: number; thinking?: number; wall?: number; serverMs?: number }
  | { op: 'server'; dt: number; ms: number }
  | { op: 'discard'; dt: number }
  | { op: 'unreported'; dt: number };

const kind = fc.constantFrom<SpeedDeltaKind>('visible', 'thinking');
const dt = fc.oneof(fc.integer({ min: 0, max: 50 }), fc.integer({ min: 0, max: 3_000 }));
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 2, arbitrary: fc.record({ op: fc.constant('start' as const), dt, kind }) },
  { weight: 6, arbitrary: fc.record({ op: fc.constant('delta' as const), dt, text: fc.string({ unit: fc.constantFrom('a', ' ', '中', 'word ', '.', '\n'), maxLength: 400 }), kind }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('tokens' as const), dt, tokens: fc.integer({ min: 0, max: 5_000 }), kind }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant('pause' as const), dt }) },
  { weight: 2, arbitrary: fc.record({
    op: fc.constant('settle' as const), dt, output: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 20_000 })),
    thinking: fc.option(fc.integer({ min: 0, max: 5_000 }), { nil: undefined }),
    wall: fc.option(fc.integer({ min: 0, max: 60_000 }), { nil: undefined }),
    serverMs: fc.option(fc.integer({ min: 0, max: 60_000 }), { nil: undefined }),
  }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('server' as const), dt, ms: fc.integer({ min: 0, max: 60_000 }) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('discard' as const), dt }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('unreported' as const), dt }) },
);

function apply(meter: CalibratedTokenSpeedMeter, o: Op, now: number, state: { turnOutput: number }): void {
  switch (o.op) {
    case 'start': meter.start(now, o.kind); break;
    case 'delta': meter.recordDelta(o.text, now, o.kind); break;
    case 'tokens': meter.recordTokens(o.tokens, now, o.kind); break;
    case 'pause': meter.pause(now); break;
    case 'settle':
      state.turnOutput += o.output;
      meter.settle(state.turnOutput, now, o.thinking, o.wall, o.serverMs === undefined ? undefined : { tokens: o.output, ms: o.serverMs });
      break;
    case 'server': meter.applyServerTiming(meter.lastRequestIndex, o.ms); break;
    case 'discard': meter.discardRequest(now); break;
    case 'unreported': meter.finishUnreportedRequest(now); break;
  }
}

function run(meter: CalibratedTokenSpeedMeter, ops: readonly Op[], onStep: (now: number, op: Op, turnOutput: number) => void, startAt = 1_000_000) {
  let now = startAt;
  const state = { turnOutput: 0 };
  for (const o of ops) {
    now += o.dt;
    apply(meter, o, now, state);
    onStep(now, o, state.turnOutput);
  }
  return now;
}

describe('CalibratedTokenSpeedMeter properties from fix history', () => {
  it('every published reading is finite, non-negative and below the validity cap', () => {
    fc.assert(fc.property(fc.array(opArb, { maxLength: 80 }), fc.boolean(), (ops, wordEstimate) => {
      const meter = new CalibratedTokenSpeedMeter(wordEstimate ? { estimate: estimateWordTokens } : { summaryLeadTokens: 100, thinkingScale: 2 });
      run(meter, ops, (now) => {
        const snap = meter.snapshot(now);
        if (!snap) return;
        for (const value of [snap.rate, snap.average, snap.tokens, snap.elapsedMs, snap.peak ?? 0, snap.measurement?.average ?? 0, snap.measurement?.latest?.rate ?? 0]) {
          expect(Number.isFinite(value)).toBe(true);
          expect(value).toBeGreaterThanOrEqual(0);
        }
        if (snap.streaming) expect(snap.rate).toBeLessThanOrEqual(10_000);
        expect(snap.peak ?? 0).toBeLessThanOrEqual(10_000);
        expect(snap.measurement?.latest?.rate ?? 0).toBeLessThanOrEqual(10_000);
        expect(snap.measurement?.average ?? 0).toBeLessThanOrEqual(10_000);
      });
    }), { seed: 0x20b01, numRuns: 400 });
  });

  it('real usage replaces the stream estimate: right after a settle the token count is the reported output', () => {
    fc.assert(fc.property(fc.array(opArb, { maxLength: 80 }), (ops) => {
      const meter = new CalibratedTokenSpeedMeter({ summaryLeadTokens: 100, thinkingScale: 2 });
      run(meter, ops, (now, op, turnOutput) => {
        if (op.op !== 'settle' || turnOutput === 0) return;
        expect(meter.snapshot(now)?.tokens).toBe(Math.round(turnOutput));
      });
    }), { seed: 0x20b02, numRuns: 400 });
  });

  it('after invalidate() nothing is published until the next turn', () => {
    fc.assert(fc.property(fc.array(opArb, { maxLength: 40 }), fc.array(opArb, { maxLength: 40 }), (before, after) => {
      const meter = new CalibratedTokenSpeedMeter();
      const end = run(meter, before, () => undefined);
      meter.invalidate();
      expect(meter.snapshot(end)).toBeUndefined();
      expect(meter.hasLiveRate).toBe(false);
      run(meter, after, (now) => {
        expect(meter.snapshot(now)).toBeUndefined();
        expect(meter.hasLiveRate).toBe(false);
      }, end);
    }), { seed: 0x20b03, numRuns: 300 });
  });

  it('time spent paused between requests never changes any reading', () => {
    fc.assert(fc.property(
      fc.array(opArb, { maxLength: 40 }),
      fc.integer({ min: 500, max: 5_000 }),
      fc.array(opArb, { maxLength: 40 }),
      fc.integer({ min: 0, max: 600_000 }),
      (before, gap, after, extra) => {
        const read = (pauseMs: number) => {
          const meter = new CalibratedTokenSpeedMeter({ summaryLeadTokens: 100, thinkingScale: 2 });
          const readings: unknown[] = [];
          const ops: Op[] = [...before, { op: 'pause', dt: 0 }, { op: 'start', dt: pauseMs, kind: 'visible' }, ...after];
          run(meter, ops, (now) => {
            const snap = meter.snapshot(now);
            readings.push(snap && {
              rate: snap.rate, average: snap.average, tokens: snap.tokens, elapsedMs: snap.elapsedMs, peak: snap.peak,
              measured: snap.measurement?.average, latest: snap.measurement?.latest?.rate, at: snap.measurement?.latest?.atMs,
            });
          });
          return readings.slice(before.length + 1);
        };
        expect(read(gap + extra)).toEqual(read(gap));
      },
    ), { seed: 0x20b04, numRuns: 300 });
  });
});
