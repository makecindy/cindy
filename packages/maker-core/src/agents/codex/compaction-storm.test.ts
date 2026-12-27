import { describe, it, expect } from 'vitest';
import {
  CompactionStormTracker,
  buildCompactionStormTerminalError,
  COMPACTION_STORM_MAX_INEFFECTIVE,
  COMPACTION_STORM_MAX_SKIPPED_USAGE,
  COMPACTION_STORM_REASON,
  COMPACTION_STORM_REASON_MODEL_SWITCH,
} from './compaction-storm.js';

type Step =
  | { kind: 'usage'; tokens: number; window?: number; output?: number }
  | { kind: 'compaction' }
  | { kind: 'tool'; signature: string };

const u = (tokens: number, opts?: { window?: number; output?: number }): Step => ({
  kind: 'usage', tokens, window: opts?.window, output: opts?.output,
});
const compact = (): Step => ({ kind: 'compaction' });
const tool = (signature: string): Step => ({ kind: 'tool', signature });

const HEALTHY_COMPACTION: Step[] = [
  u(236_640), u(241_972), compact(), u(0), u(30_738), u(41_455),
];

const STORM_ROUNDS: Step[] = [
  u(470_586), u(176_539), compact(), u(0), u(326_503), u(326_503),
  u(32_283), compact(), u(0), u(325_868), u(325_868),
  u(30_544), compact(), u(0), u(325_922), u(325_922),
  u(30_513), compact(), u(0), u(0), u(327_909),
];

function run(
  tracker: CompactionStormTracker,
  steps: readonly Step[],
  startMs = 0,
  stepMs = 10_000,
): Array<ReturnType<CompactionStormTracker['noteUsage']>> {
  const out: Array<ReturnType<CompactionStormTracker['noteUsage']>> = [];
  steps.forEach((s, i) => {
    if (s.kind === 'compaction') tracker.noteCompaction();
    else if (s.kind === 'tool') tracker.noteToolCompletion(s.signature);
    else out.push(tracker.noteUsage(s.tokens, startMs + i * stepMs, {
      reportedContextWindow: s.window,
      outputTokens: s.output,
    }));
  });
  return out;
}

describe('CompactionStormTracker', () => {
  it('实测风暴序列会熔断(含压缩后紧跟的 0 标记)', () => {
    const tracker = new CompactionStormTracker();
    const decisions = run(tracker, STORM_ROUNDS);
    const escalated = decisions.filter((d) => d?.escalate);
    expect(escalated.length).toBeGreaterThan(0);
    expect(escalated[0]?.ineffectiveCount).toBe(COMPACTION_STORM_MAX_INEFFECTIVE);
    expect(escalated[0]?.preCompactionTokens).toBeLessThan(50_000);
    expect(escalated[0]?.contextTokens).toBeGreaterThan(300_000);
  });

  it('压缩后紧跟的 0 不会被当成压缩后水位', () => {
    const tracker = new CompactionStormTracker();
    const decisions = run(tracker, [
      u(326_503), u(32_283), compact(), u(0), u(325_868),
    ]);
    const judged = decisions.filter((d) => d !== null);
    expect(judged).toHaveLength(1);
    expect(judged[0]?.ineffectiveCount).toBe(1);
    expect(judged[0]?.preCompactionTokens).toBe(32_283);
    expect(judged[0]?.contextTokens).toBe(325_868);
  });

  it('连发两条 0 也照样找到 post', () => {
    const tracker = new CompactionStormTracker();
    const decisions = run(tracker, [
      u(325_922), u(30_513), compact(), u(0), u(0), u(327_909),
    ]);
    expect(decisions.filter((d) => d !== null)).toHaveLength(1);
  });

  it('非正值超过上限后放弃这次边界, 不让后续普通 usage 冒名顶替', () => {
    const tracker = new CompactionStormTracker();
    const zeros: Step[] = Array.from(
      { length: COMPACTION_STORM_MAX_SKIPPED_USAGE + 1 },
      () => u(0),
    );
    const decisions = run(tracker, [
      u(200_000), compact(), ...zeros,
      u(320_000),
      u(330_000),
    ]);
    expect(decisions.every((d) => d === null)).toBe(true);
  });

  it('长 turn 里多次有效压缩、每次回到相近 floor —— 不熔断', () => {
    const tracker = new CompactionStormTracker();
    const steps: Step[] = [];
    for (const [pre, post] of [
      [210_000, 30_000],
      [205_000, 31_000],
      [198_000, 29_000],
      [212_000, 32_000],
      [207_000, 30_500],
    ] as const) {
      steps.push(u(pre), compact(), u(0), u(post));
    }
    const decisions = run(tracker, steps);
    expect(decisions.some((d) => d?.escalate)).toBe(false);
    expect(decisions.every((d) => d === null)).toBe(true);
  });

  it('实测正常压缩不熔断', () => {
    const tracker = new CompactionStormTracker();
    const decisions = run(tracker, HEALTHY_COMPACTION);
    expect(decisions.every((d) => d === null)).toBe(true);
  });

  it('中途一次有效压缩就清零连续计数', () => {
    const tracker = new CompactionStormTracker();
    const steps: Step[] = [
      u(30_000), compact(), u(0), u(326_000),
      u(30_100), compact(), u(0), u(326_100),
      u(200_000), compact(), u(0), u(30_000),
      u(30_200), compact(), u(0), u(325_000),
      u(30_300), compact(), u(0), u(325_500),
    ];
    const decisions = run(tracker, steps);
    expect(decisions.some((d) => d?.escalate)).toBe(false);
    const judged = decisions.filter((d) => d !== null);
    expect(judged.at(-1)?.ineffectiveCount).toBe(2);
  });

  it('水位不降反涨算无效压缩', () => {
    const tracker = new CompactionStormTracker();
    const decisions = run(tracker, [
      u(300_000), compact(), u(0), u(310_000),
      u(310_000), compact(), u(0), u(320_000),
      u(320_000), compact(), u(0), u(330_000),
    ]);
    expect(decisions.at(-1)?.escalate).toBe(true);
  });

  it('turn 中途的常规 usage 不参与判定, 只更新 pre 候选', () => {
    const tracker = new CompactionStormTracker();
    const decisions = run(tracker, [u(120_000), u(180_000), u(240_000)]);
    expect(decisions.every((d) => d === null)).toBe(true);

    const after = run(tracker, [compact(), u(0), u(30_000)], 100_000);
    expect(after.every((d) => d === null)).toBe(true);
  });

  it('跨 turn 的连续压缩照常累计 —— 病因是会话级的', () => {
    const tracker = new CompactionStormTracker();
    const decisions = run(tracker, STORM_ROUNDS);
    expect(decisions.some((d) => d?.escalate)).toBe(true);
  });

  it('reset 后重新计数 (用户发新消息)', () => {
    const tracker = new CompactionStormTracker();
    run(tracker, STORM_ROUNDS);
    tracker.reset();

    const decisions = run(tracker, [
      u(30_000), compact(), u(0), u(326_000),
      u(30_100), compact(), u(0), u(326_100),
    ]);
    expect(decisions.some((d) => d?.escalate)).toBe(false);
  });

  it('会话刚起就压缩 (没有 pre) 时只建基线, 不判定', () => {
    const tracker = new CompactionStormTracker();
    const decisions = run(tracker, [compact(), u(0), u(326_000)]);
    expect(decisions.every((d) => d === null)).toBe(true);
  });

  it('无效或非正的 token 数不参与判定', () => {
    const tracker = new CompactionStormTracker();
    expect(tracker.noteUsage(0, 0)).toBeNull();
    expect(tracker.noteUsage(Number.NaN, 0)).toBeNull();
  });

  it('吃 last.inputTokens(单次请求的完整 prompt)才判得对; 喂 total 会失效', () => {
    const REAL = [
      { last: 28_610, cached: 3_712, total: 28_610 },
      { last: 39_722, cached: 28_288, total: 68_332 },
      { last: 42_895, cached: 39_552, total: 111_227 },
      { last: 54_840, cached: 42_624, total: 166_067 },
    ];
    for (let i = 1; i < REAL.length; i += 1) {
      expect(REAL[i].total - REAL[i - 1].total).toBe(REAL[i].last);
    }
    for (let i = 1; i < REAL.length; i += 1) {
      expect(REAL[i].cached).toBeLessThanOrEqual(REAL[i - 1].last);
      expect(REAL[i].cached).toBeGreaterThan(REAL[i - 1].last * 0.95);
    }

    expect(run(new CompactionStormTracker(), STORM_ROUNDS).some((d) => d?.escalate)).toBe(true);
    expect(run(new CompactionStormTracker(), HEALTHY_COMPACTION).every((d) => d === null)).toBe(
      true,
    );

    let acc = 0;
    const healthyAsTotal: Step[] = HEALTHY_COMPACTION.map((s) => {
      if (s.kind !== 'usage') return s;
      acc += s.tokens;
      return u(acc);
    });
    const repeated = [...healthyAsTotal, ...healthyAsTotal, ...healthyAsTotal];
    expect(run(new CompactionStormTracker(), repeated).some((d) => d?.escalate)).toBe(true);
  });
});

describe('CompactionStormTracker 产品化长轮次局部压缩', () => {
  const WINDOW = 244_800;
  const READINGS = [190_996, 170_492, 172_657, 173_663, 174_861] as const;
  const SEGMENT_TOOLS = [
    'commandExecution:whisper --start 0 --end 60 seg-0-60.wav',
    'commandExecution:whisper --start 60 --end 120 seg-60-120.wav',
    'commandExecution:whisper --start 120 --end 180 seg-120-180.wav',
    'commandExecution:whisper --start 180 --end 240 seg-180-240.wav',
  ] as const;
  const SEGMENT_OUTPUTS = [820, 910, 1_040, 1_130] as const;

  function replay(opts?: {
    window?: number;
    tools?: readonly string[];
    outputs?: readonly number[];
  }): Step[] {
    const window = opts?.window ?? WINDOW;
    const tools = opts?.tools ?? SEGMENT_TOOLS;
    const outputs = opts?.outputs ?? SEGMENT_OUTPUTS;
    const steps: Step[] = [];
    for (let i = 0; i < 4; i += 1) {
      steps.push(
        tool(tools[i]!),
        u(READINGS[i]!, { window, output: outputs[i] }),
        compact(),
        u(0, { window, output: 0 }),
        u(READINGS[i + 1]!, { window, output: outputs[i] }),
      );
    }
    return steps;
  }

  it('回放 244800 窗口下略涨的四段处理不熔断: 每段不同音频区间与输出推进', () => {
    const decisions = run(new CompactionStormTracker(), replay());
    expect(decisions.some((d) => d?.escalate)).toBe(false);
    expect(decisions.filter((d) => d !== null)).toHaveLength(0);
  });

  it('高占用窗口内连续清理音频，压缩后读数变化不大但仍在处理新片段', () => {
    const tracker = new CompactionStormTracker();
    const usage = { reportedContextWindow: 414_200, outputTokens: 140 };
    for (const [i, [pre, post, durationMs]] of [
      [372_405, 338_851, 74],
      [339_832, 339_887, 74],
      [340_143, 341_151, 80],
    ].entries()) {
      tracker.noteToolCompletion(SEGMENT_TOOLS[i]!);
      tracker.noteUsage(pre!, i * 1_000, usage);
      tracker.noteCompaction({ durationMs: durationMs! });
      tracker.noteUsage(0, i * 1_000 + 100);
      expect(tracker.noteUsage(post!, i * 1_000 + 200, usage)).toBeNull();
    }
  });

  it.each([
    ['未上报耗时', undefined, 368_000, 414_200],
    ['耗时为零', 0, 368_000, 414_200],
    ['时间倒退', -1, 368_000, 414_200],
    ['耗时较长', 30_000, 368_000, 414_200],
    ['窗口发生变化', 80, 368_000, 436_000],
    ['窗口接近耗尽', 80, 399_000, 414_200],
    ['压缩后输入明显增长', 80, 383_000, 414_200],
  ] as const)('高占用窗口下%s时仍累计无效压缩', (_, durationMs, post, window) => {
    const tracker = new CompactionStormTracker();
    for (let i = 0; i < 3; i += 1) {
      tracker.noteToolCompletion(SEGMENT_TOOLS[i]!);
      tracker.noteUsage(360_000, i * 1_000, { reportedContextWindow: 414_200, outputTokens: 200 });
      tracker.noteCompaction({ durationMs });
      const decision = tracker.noteUsage(post, i * 1_000 + 100, { reportedContextWindow: window });
      expect(decision?.ineffectiveCount).toBe(i + 1);
      expect(decision?.escalate).toBe(i === 2);
    }
  });

  it.each([
    [380_000, 390_000, undefined, false],
    [380_000, 390_000, 390_000, true],
    [390_000, 380_000, 390_000, true],
    [390_000, 395_000, undefined, true],
    [395_000, 390_000, undefined, true],
  ] as const)('短时压缩前后都需保留余量（%i → %i，配置上限 %s）', (pre, post, autoCompactLimit, blocked) => {
    const tracker = new CompactionStormTracker();
    const usage = { reportedContextWindow: 414_200, outputTokens: 140 };
    tracker.noteToolCompletion('imageView:frame.jpg');
    tracker.noteUsage(pre, 0, usage);
    tracker.noteCompaction({ durationMs: 90, autoCompactLimit });
    expect(tracker.noteUsage(post, 100, usage) !== null).toBe(blocked);
  });

  it('短时清理也需要新的工具结果和模型输出，重复工作和空转仍会熔断', () => {
    const tracker = new CompactionStormTracker();
    const usage = { reportedContextWindow: 414_200, outputTokens: 100 };
    for (let i = 0; i < 4; i += 1) {
      tracker.noteToolCompletion(SEGMENT_TOOLS[i === 3 ? 1 : 0]!);
      tracker.noteUsage(370_000, i * 1_000, { ...usage, outputTokens: i === 3 ? 0 : 100 });
      tracker.noteCompaction({ durationMs: 90 });
      const decision = tracker.noteUsage(370_500, i * 1_000 + 100, { ...usage, outputTokens: 0 });
      expect(decision?.ineffectiveCount ?? 0).toBe(i);
      expect(!!decision?.escalate).toBe(i === 3);
    }
  });

  it('重复相似工具调用不豁免: 同一签名每段重复仍熔断', () => {
    const decisions = run(new CompactionStormTracker(), replay({
      tools: SEGMENT_TOOLS.map(() => SEGMENT_TOOLS[0]!),
    }));
    expect(decisions.some((d) => d?.escalate)).toBe(true);
  });

  it('没有可验证工具完成不豁免: 只有窗口余量仍熔断', () => {
    const steps = replay();
    const decisions = run(
      new CompactionStormTracker(),
      steps.filter((s) => s.kind !== 'tool'),
    );
    expect(decisions.some((d) => d?.escalate)).toBe(true);
  });

  it('工具签名只在首段不同、后续重复上一段时不持续豁免', () => {
    const decisions = run(new CompactionStormTracker(), replay({
      tools: [SEGMENT_TOOLS[0]!, SEGMENT_TOOLS[1]!, SEGMENT_TOOLS[1]!, SEGMENT_TOOLS[1]!],
    }));
    const judged = decisions.filter((d) => d !== null);
    expect(judged.map((d) => d?.ineffectiveCount)).toEqual([1, 2]);
    expect(decisions.some((d) => d?.escalate)).toBe(false);
  });

  it('没有上游窗口证据不豁免', () => {
    const steps: Step[] = [];
    for (let i = 0; i < 4; i += 1) {
      steps.push(
        tool(SEGMENT_TOOLS[i]!),
        u(READINGS[i]!, { output: SEGMENT_OUTPUTS[i] }),
        compact(),
        u(0),
        u(READINGS[i + 1]!, { output: SEGMENT_OUTPUTS[i] }),
      );
    }
    expect(run(new CompactionStormTracker(), steps).some((d) => d?.escalate)).toBe(true);
  });

  it('没有输出推进不豁免', () => {
    const decisions = run(new CompactionStormTracker(), replay({
      outputs: SEGMENT_OUTPUTS.map(() => 0),
    }));
    expect(decisions.some((d) => d?.escalate)).toBe(true);
  });

  it('交替重复两个固定签名不能轮流冒充新工作: 无新增签名后仍熔断', () => {
    const steps: Step[] = [];
    for (let i = 0; i < 10; i += 1) {
      steps.push(
        tool(i % 2 === 0 ? 'commandExecution:cat 0.log' : 'commandExecution:cat 1.log'),
        u(170_000 + 100 * i, { window: WINDOW, output: 40 }),
        compact(),
        u(0, { window: WINDOW, output: 0 }),
        u(170_100 + 100 * i, { window: WINDOW, output: 20 }),
      );
    }
    const decisions = run(new CompactionStormTracker(), steps, 0, 1_000);
    const judged = decisions.filter((d) => d !== null);
    expect(judged.slice(0, 3).map((d) => d?.ineffectiveCount)).toEqual([1, 2, 3]);
    expect(decisions.some((d) => d?.escalate)).toBe(true);
  });

  it('窗口只在首段上报、后续段压缩前后读数均无窗口时不豁免', () => {
    const steps: Step[] = [];
    for (let i = 0; i < 4; i += 1) {
      const window = i === 0 ? WINDOW : undefined;
      steps.push(
        tool(SEGMENT_TOOLS[i]!),
        u(170_000 + 100 * i, { window, output: 40 }),
        compact(),
        u(0),
        u(170_100 + 100 * i, { window, output: 20 }),
      );
    }
    const decisions = run(new CompactionStormTracker(), steps, 0, 1_000);
    const judged = decisions.filter((d) => d !== null);
    expect(judged.map((d) => d?.ineffectiveCount)).toEqual([1, 2, 3]);
    expect(decisions.some((d) => d?.escalate)).toBe(true);
  });

  it('只有压缩前读数上报窗口、压缩后读数无窗口时不豁免', () => {
    const steps: Step[] = [];
    for (let i = 0; i < 3; i += 1) {
      steps.push(
        tool(SEGMENT_TOOLS[i]!),
        u(170_000 + 100 * i, { window: WINDOW, output: 40 }),
        compact(),
        u(0),
        u(170_100 + 100 * i, { output: 20 }),
      );
    }
    const decisions = run(new CompactionStormTracker(), steps, 0, 1_000);
    const judged = decisions.filter((d) => d !== null);
    expect(judged.map((d) => d?.ineffectiveCount)).toEqual([1, 2, 3]);
    expect(decisions.some((d) => d?.escalate)).toBe(true);
  });

  it('只有压缩后读数上报窗口、压缩前读数无窗口时不豁免', () => {
    const steps: Step[] = [];
    for (let i = 0; i < 3; i += 1) {
      steps.push(
        tool(SEGMENT_TOOLS[i]!),
        u(170_000 + 100 * i, { output: 40 }),
        compact(),
        u(0),
        u(170_100 + 100 * i, { window: WINDOW, output: 20 }),
      );
    }
    const decisions = run(new CompactionStormTracker(), steps, 0, 1_000);
    const judged = decisions.filter((d) => d !== null);
    expect(judged.map((d) => d?.ineffectiveCount)).toEqual([1, 2, 3]);
    expect(decisions.some((d) => d?.escalate)).toBe(true);
  });

  it('同一段里更早读数的窗口不替无窗口的压缩前读数作证据', () => {
    const steps: Step[] = [];
    for (let i = 0; i < 3; i += 1) {
      steps.push(
        tool(SEGMENT_TOOLS[i]!),
        u(169_000 + 100 * i, { window: WINDOW, output: 10 }),
        u(170_000 + 100 * i, { output: 40 }),
        compact(),
        u(0),
        u(170_100 + 100 * i, { window: WINDOW, output: 20 }),
      );
    }
    const decisions = run(new CompactionStormTracker(), steps, 0, 1_000);
    const judged = decisions.filter((d) => d !== null);
    expect(judged.map((d) => d?.ineffectiveCount)).toEqual([1, 2, 3]);
    expect(decisions.some((d) => d?.escalate)).toBe(true);
  });

  it('切模型沿用旧小窗口时不豁免: 读数贴近上游小窗口仍熔断', () => {
    const decisions = run(new CompactionStormTracker(), replay({ window: 190_000 }));
    expect(decisions.some((d) => d?.escalate)).toBe(true);
  });

  it('压缩后读数暴涨不是略涨不豁免: 低位快照跳到数倍仍熔断', () => {
    const steps: Step[] = [];
    const rounds: ReadonlyArray<readonly [number, number]> = [
      [32_283, 325_868],
      [30_544, 325_922],
      [30_513, 327_909],
    ];
    rounds.forEach(([pre, post], i) => {
      steps.push(
        tool(SEGMENT_TOOLS[i]!),
        u(pre, { window: 500_000, output: 900 + i }),
        compact(),
        u(0, { window: 500_000, output: 0 }),
        u(post, { window: 500_000, output: 900 + i }),
      );
    });
    expect(run(new CompactionStormTracker(), steps).some((d) => d?.escalate)).toBe(true);
  });
});

describe('buildCompactionStormTerminalError', () => {
  it('切过模型时点名两个模型与可操作出路, 并用切模型专用 reason', () => {
    const { reason, message } = buildCompactionStormTerminalError({
      ineffectiveCount: 3,
      contextTokens: 326_827,
      elapsedMs: 120_000,
      switchedModel: { from: 'codex/gpt-5.6-sol', to: 'claude-opus-5' },
    });
    expect(reason).toBe(COMPACTION_STORM_REASON_MODEL_SWITCH);
    expect(message).toContain('codex/gpt-5.6-sol');
    expect(message).toContain('claude-opus-5');
    expect(message).toContain('326827');
    expect(message).toContain('start a new task');
    expect(message).toContain(
      '3 compactions over 120s; the latest reported input size was about 326827 tokens.',
    );
  });

  it('没有切模型记录时用通用 reason, 且不猜原因', () => {
    const { reason, message } = buildCompactionStormTerminalError({
      ineffectiveCount: 3,
      contextTokens: 326_827,
      elapsedMs: 120_000,
      switchedModel: null,
    });
    expect(reason).toBe(COMPACTION_STORM_REASON);
    expect(reason).not.toBe(COMPACTION_STORM_REASON_MODEL_SWITCH);
    expect(message).not.toContain('switched model');
    expect(message).not.toContain('Switch back');
    expect(message).not.toContain('system prompt and tool definitions');
    expect(message).not.toContain('Start a new task');
    expect(message).toContain('The cause has not been determined');
  });

  it('reports the latest waterline without attributing the reported MiniMax storm to a fixed prefix', () => {
    const decisions = run(new CompactionStormTracker(), [
      u(18_456), compact(), u(0), u(345_447),
      u(16_485), compact(), u(0), u(345_260),
      u(18_934), compact(), u(0), u(345_415),
    ]);
    const storm = decisions.find((decision) => decision?.escalate);
    expect(storm?.ineffectiveCount).toBe(3);
    const { reason, message } = buildCompactionStormTerminalError(storm!);
    expect(reason).toBe(COMPACTION_STORM_REASON);
    expect(message).toContain('latest reported input size was about 345415 tokens');
    expect(message).toContain('interrupted automatically');
    expect(message).not.toMatch(/system prompt|tool definitions|[Ss]tart a new task/);
  });

  it('两个 reason 必须不同 —— 否则本地化文案无从区分证据', () => {
    expect(COMPACTION_STORM_REASON).not.toBe(COMPACTION_STORM_REASON_MODEL_SWITCH);
  });

  it('reason 与 message 永远一致地反映有没有切换证据', () => {
    for (const switchedModel of [null, { from: 'a', to: 'b' }] as const) {
      const { reason, message } = buildCompactionStormTerminalError({
        ineffectiveCount: 3,
        contextTokens: 1_000,
        elapsedMs: 1_000,
        switchedModel,
      });
      const reasonClaimsSwitch = reason === COMPACTION_STORM_REASON_MODEL_SWITCH;
      const messageClaimsSwitch = message.includes('switched model');
      expect(reasonClaimsSwitch).toBe(messageClaimsSwitch);
      expect(reasonClaimsSwitch).toBe(switchedModel !== null);
    }
  });
});
