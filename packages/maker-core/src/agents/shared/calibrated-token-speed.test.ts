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

/** Applies one operation; `state.turnOutput` is the turn's real output reported so far. */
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

/**
 * 测试价值(properties from fix history)
 * - 生产入口与可观察结果:CalibratedTokenSpeedMeter 的公开操作(start / recordDelta / recordTokens / pause /
 *   settle / applyServerTiming / discardRequest / finishUnreportedRequest / invalidate)在任意操作序列下
 *   snapshot() 发布给状态栏、速度图与手机端的读数。
 * - Bug 依据:fc2020e5b46(报告零输出的请求保留了流式估算)、58de18148f0(暂停、重试与压缩的时间进入了
 *   live tok/s 窗口)、905bb92cf53(主机挂起后仍发布速度;invalidate() 由该修复引入,修复前不可运行)。
 * - 现有覆盖缺口:本模块此前只经 Claude / Codex / Pi / ACP 翻译器的固定时序间接覆盖,没有直接测试文件;
 *   这里用随机操作序列覆盖整类输入,所以新建本文件。
 * - 最小失败输入:见各性质注释(修复前版本实测的收缩反例)。
 * - tier:unit(纯内存,时间戳全部显式传入)。实测耗时:单独运行约 1.2s(4 条性质约 0.15s)。
 *
 * 已知未约束的情况(报告,不在此修):第一个请求整块到达、尚无任何已测速度、调用方又不给 requestWallMs
 * (Claude 路径)时,这段输出按 0ms 记入,之后不会再按测到的速度重新计时;回合结束后的平均速度因此可以
 * 超过 MAX_VALID_TPS。例:settle(2079) 后流式约 1s、再 settle(+7922),结束读数 10001 tok/s。故第一条性质
 * 只约束流式中的 rate、峰值与实测读数,不约束结束后的 average。
 */
describe('CalibratedTokenSpeedMeter properties from fix history', () => {
  // 所有读数有限、非负;流式中的 rate、峰值与实测读数不超过有效上限。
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
        // Live and measured rates are bounded; a finished turn's average is not (see the note above the describe).
        if (snap.streaming) expect(snap.rate).toBeLessThanOrEqual(10_000);
        expect(snap.peak ?? 0).toBeLessThanOrEqual(10_000);
        expect(snap.measurement?.latest?.rate ?? 0).toBeLessThanOrEqual(10_000);
        expect(snap.measurement?.average ?? 0).toBeLessThanOrEqual(10_000);
      });
    }), { seed: 0x20b01, numRuns: 400 });
  });

  // fc2020e5b46:真实用量替换流式估算——每次 settle 之后 tokens 恰为已报告的回合输出。修复前收缩反例:
  // settle(1)、recordTokens(1, visible)、settle(+0) → tokens 为 2(零输出请求的估算没有被清掉)。
  it('real usage replaces the stream estimate: right after a settle the token count is the reported output', () => {
    fc.assert(fc.property(fc.array(opArb, { maxLength: 80 }), (ops) => {
      const meter = new CalibratedTokenSpeedMeter({ summaryLeadTokens: 100, thinkingScale: 2 });
      run(meter, ops, (now, op, turnOutput) => {
        if (op.op !== 'settle' || turnOutput === 0) return;
        expect(meter.snapshot(now)?.tokens).toBe(Math.round(turnOutput));
      });
    }), { seed: 0x20b02, numRuns: 400 });
  });

  // 905bb92cf53:时钟不可信(主机挂起)后本回合不再发布任何速度。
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

  // 58de18148f0:请求之间暂停多久都不改变之后的任何读数。修复前收缩反例:delta('a')、暂停 500ms 与 1001ms
  // 后再流式一段,两者读数不同(暂停时间进入了窗口)。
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
