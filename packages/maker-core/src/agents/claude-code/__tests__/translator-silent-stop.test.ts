import { describe, expect, it, vi } from 'vitest';

import { createAsyncQueue } from '../../shared/async-queue.js';
import { UsageTracker } from '../../shared/usage-tracker.js';
import {
  newRuntimeState,
  translateSdkMessage,
  type TurnState,
} from '../translator.js';
import type { AgentEvent } from '../../../types/events.js';

// silent-stop 判定单测:上游偶发用一条空内容 assistant 消息收尾"干到一半"的
// turn(空 thinking + end_turn,或 SSE 静默中断后 stop_reason 缺失;社区同型
// anthropics/claude-code#50597 / #38905)。验证三件事:
//  1) 命中形态时落 WARN 日志(dev 排查);
//  2) 命中时 done.data 附加 silentStop 标记(host 自动续跑守卫的决策信号);
//  3) 事件流其余零变更 —— status Done + done 照发、不发 error(与 empty-response
//     终态收尾路径明确区分);不命中时 done.data 不带标记。

function createTurnState(): TurnState {
  return {
    text: '',
    toolUses: 0,
    apiCalls: 0,
    sawCompactBoundary: false,
    hasEmittedText: false,
    uiEmittedText: '',
    pendingApiError: null,
    interruptRequested: false,
    generation: 0,
    interruptGeneration: 0,
    lastAssistantMsgHadSubstance: true,
  };
}

function createCtx(tracker: UsageTracker) {
  return {
    rt: newRuntimeState(),
    turn: createTurnState(),
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    getModel: () => 'claude-fable-5',
    getEffort: () => 'high' as const,
    getPermissionMode: () => 'auto' as const,
    onSessionId: vi.fn(),
    getSdkSessionId: () => undefined,
    getLogTitle: () => undefined,
    tracker,
    getModelContextWindow: () => 1_000_000,
  };
}

async function drain(queue: ReturnType<typeof createAsyncQueue<AgentEvent>>): Promise<AgentEvent[]> {
  queue.end();
  const events: AgentEvent[] = [];
  for await (const event of queue) events.push(event);
  return events;
}

function doneSilentStopFlag(events: AgentEvent[]): boolean | undefined {
  const done = events.find((e) => e.type === 'done');
  return (done?.data as { silentStop?: boolean } | undefined)?.silentStop;
}

function silentStopWarned(ctx: ReturnType<typeof createCtx>): boolean {
  return ctx.log.warn.mock.calls.some(
    ([message]) => typeof message === 'string' && message.includes('silent stop'),
  );
}

/** 干活形态的前半段: 一条带 tool_use 的 assistant 消息(toolUses>0 且 substance=true)。 */
function pushToolUseMessage(queue: ReturnType<typeof createAsyncQueue<AgentEvent>>, ctx: ReturnType<typeof createCtx>): void {
  translateSdkMessage(
    { type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-fable-5', usage: { input_tokens: 1000 } } } },
    queue,
    ctx,
  );
  translateSdkMessage(
    {
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/tmp/a' } }] },
    },
    queue,
    ctx,
  );
}

/** 事故形态的收尾: 最后一条 assistant 消息只有一个空 thinking 块(#50597 指纹)。 */
function pushEmptyThinkingMessage(queue: ReturnType<typeof createAsyncQueue<AgentEvent>>, ctx: ReturnType<typeof createCtx>): void {
  translateSdkMessage(
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '', signature: 'sig' }] } },
    queue,
    ctx,
  );
}

const NON_EMPTY_USAGE = { input_tokens: 1000, output_tokens: 2 };

describe('Claude Code translator silent-stop observation (log only)', () => {
  it('logs a silent-stop WARN when a mid-task turn ends with an empty assistant message (stop_reason missing)', async () => {
    // #38905 形态: SSE 静默中断, result 无 stop_reason、无兜底文本。
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushToolUseMessage(queue, ctx);
    translateSdkMessage(
      { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '继续分析中', signature: 'sig-2' }] } },
      queue,
      ctx,
    );
    translateSdkMessage(
      { type: 'result', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(silentStopWarned(ctx), 'must log silent-stop WARN').toBe(true);
    // done.data 附加 silentStop 标记给 host 守卫; 其余收尾照旧, 不发 error。
    expect(doneSilentStopFlag(events), 'done.data.silentStop must be true').toBe(true);
    expect(events.some((e) => e.type === 'done')).toBe(true);
    expect(events.some((e) => e.type === 'status' && (e.data as { status?: string }).status === 'Done')).toBe(true);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('logs a silent-stop WARN for the end_turn variant too (#50597 fingerprint)', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushToolUseMessage(queue, ctx);
    pushEmptyThinkingMessage(queue, ctx);
    translateSdkMessage(
      { type: 'result', stop_reason: 'end_turn', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(silentStopWarned(ctx)).toBe(true);
    expect(doneSilentStopFlag(events)).toBe(true);
  });

  it('hides a leaked Grok stop token without treating the wrap-up as silent-stop', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushToolUseMessage(queue, ctx);
    translateSdkMessage(
      { type: 'assistant', message: { content: [{ type: 'text', text: '<|eos|>' }] } },
      queue,
      ctx,
    );
    translateSdkMessage(
      { type: 'result', stop_reason: 'end_turn', result: '<|eos|>', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(events.filter((event) => event.type === 'text')).toEqual([]);
    expect(ctx.turn.lastAssistantMsgHadSubstance).toBe(true);
    expect(silentStopWarned(ctx)).toBe(false);
    expect(doneSilentStopFlag(events)).toBeUndefined();
  });

  it('does NOT log when the final assistant message carries text (normal completion)', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushToolUseMessage(queue, ctx);
    translateSdkMessage(
      { type: 'assistant', message: { content: [{ type: 'text', text: '任务完成。' }] } },
      queue,
      ctx,
    );
    translateSdkMessage(
      { type: 'result', stop_reason: 'end_turn', result: '任务完成。', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(silentStopWarned(ctx)).toBe(false);
    expect(doneSilentStopFlag(events), 'normal turn done.data must NOT carry silentStop').toBeUndefined();
  });

  it('does NOT log when the final assistant message is a tool_use (AskUserQuestion-like waits)', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushToolUseMessage(queue, ctx);
    translateSdkMessage(
      { type: 'result', stop_reason: 'end_turn', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    await drain(queue);
    expect(silentStopWarned(ctx)).toBe(false);
  });

  it('does NOT log on an is_error result (error path owns that turn)', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushToolUseMessage(queue, ctx);
    pushEmptyThinkingMessage(queue, ctx);
    translateSdkMessage(
      { type: 'result', is_error: true, result: 'boom', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    await drain(queue);
    expect(silentStopWarned(ctx)).toBe(false);
  });

  it('does NOT log when the turn was interrupted by maker (user stop / watchdog)', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushToolUseMessage(queue, ctx);
    pushEmptyThinkingMessage(queue, ctx);
    ctx.turn.interruptRequested = true;
    translateSdkMessage(
      { type: 'result', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    await drain(queue);
    expect(silentStopWarned(ctx)).toBe(false);
  });

  it('marks a zero-tool thinking-only turn as a silent stop', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-fable-5', usage: { input_tokens: 1000 } } } },
      queue,
      ctx,
    );
    pushEmptyThinkingMessage(queue, ctx);
    translateSdkMessage(
      { type: 'result', stop_reason: 'end_turn', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(silentStopWarned(ctx)).toBe(true);
    expect(doneSilentStopFlag(events)).toBe(true);
  });

  it('marks the thinking-only auto-resume turn after a tool turn also silently stops', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushToolUseMessage(queue, ctx);
    pushEmptyThinkingMessage(queue, ctx);
    translateSdkMessage(
      { type: 'result', stop_reason: 'end_turn', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-fable-5', usage: { input_tokens: 2000 } } } },
      queue,
      ctx,
    );
    translateSdkMessage(
      { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '续跑后仍在分析', signature: 'sig-2' }] } },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        stop_reason: 'end_turn',
        total_cost_usd: 0.2,
        usage: { input_tokens: 2000, output_tokens: 4 },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const flags = events
      .filter((event) => event.type === 'done')
      .map((event) => (event.data as { silentStop?: boolean }).silentStop);
    expect(flags).toEqual([true, true]);
  });

  it('does NOT mark a zero-tool turn that already emitted visible text before trailing thinking', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-fable-5', usage: { input_tokens: 1000 } } } },
      queue,
      ctx,
    );
    translateSdkMessage(
      { type: 'assistant', message: { content: [{ type: 'text', text: '先给你结论。' }] } },
      queue,
      ctx,
    );
    pushEmptyThinkingMessage(queue, ctx);
    translateSdkMessage(
      { type: 'result', stop_reason: 'end_turn', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(silentStopWarned(ctx)).toBe(false);
    expect(doneSilentStopFlag(events)).toBeUndefined();
  });

  /**
   * #8240 regression / unit: exercise the production Claude translator. Existing visible-text
   * coverage used a zero-tool turn, while the `toolUses > 0` exception still marked this shape
   * silent. The minimal failure input is a tool call, visible assistant text, then only a
   * redacted_thinking block before end_turn; already-delivered text must prevent auto-resume.
   */
  it('does NOT mark a tool turn silent after visible text and trailing redacted thinking', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushToolUseMessage(queue, ctx);
    translateSdkMessage(
      { type: 'assistant', message: { content: [{ type: 'text', text: '已经完成并给出结果。' }] } },
      queue,
      ctx,
    );
    translateSdkMessage(
      { type: 'assistant', message: { content: [{ type: 'redacted_thinking', data: 'opaque' }] } },
      queue,
      ctx,
    );
    translateSdkMessage(
      { type: 'result', stop_reason: 'end_turn', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(silentStopWarned(ctx)).toBe(false);
    expect(doneSilentStopFlag(events)).toBeUndefined();
    expect(events.some((event) => event.type === 'text' && (event.data as { text?: string }).text === '已经完成并给出结果。')).toBe(true);
  });

  it('treats unknown assistant blocks as substance instead of auto-resuming them', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-fable-5', usage: { input_tokens: 1000 } } } },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'assistant',
        message: { content: [{ type: 'server_tool_use', id: 'server-tool-1', name: 'web_search' }] },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      { type: 'result', stop_reason: 'end_turn', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(silentStopWarned(ctx)).toBe(false);
    expect(doneSilentStopFlag(events)).toBeUndefined();
  });

  it('does NOT log when result.result repairs the missing tail (truncation fallback already recovers)', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushToolUseMessage(queue, ctx);
    pushEmptyThinkingMessage(queue, ctx);
    translateSdkMessage(
      { type: 'result', stop_reason: 'end_turn', result: '最终回复', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(silentStopWarned(ctx)).toBe(false);
    // 尾部兜底把 result.result 补推成了正文, turn 对用户可见地"有产出"。
    expect(events.some((e) => e.type === 'text' && (e.data as { text?: string }).text === '最终回复')).toBe(true);
  });

  it('does NOT double-report an empty-response turn (that guard owns whole-turn-empty)', async () => {
    // 整轮 0 产出 + usage 全 0 走 isEmptyResponseTurn 的终态 error 收尾, silent-stop 不叠加。
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-fable-5', usage: { input_tokens: 0 } } } },
      queue,
      ctx,
    );
    translateSdkMessage(
      { type: 'result', stop_reason: 'end_turn', total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(events.some((e) => e.type === 'error' && (e.data as { reason?: string }).reason === 'empty-response')).toBe(true);
    expect(silentStopWarned(ctx)).toBe(false);
  });

  // 测试价值：依据供应商安全拦截应保留决定、不自动续跑的契约；此前 Anthropic 返回 stop_reason='refusal' 且正文为空时，
  // 用量非零会标成 silentStop:true 触发自动发「继续」，用量为零会标成 empty-response 触发自动重发；
  // 生产入口 translateSdkMessage；最小失败输入为 stop_reason:'refusal' 的零用量与非零用量 result；tier: unit。
  it.each([
    ['non-zero usage refusal', NON_EMPTY_USAGE],
    ['zero-usage refusal', { input_tokens: 0, output_tokens: 0 }],
  ] as const)('surfaces %s as provider-safety-refusal without silentStop or empty-response retry', async (_case, usage) => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-fable-5', usage: { input_tokens: usage.input_tokens } } } },
      queue,
      ctx,
    );
    translateSdkMessage(
      { type: 'result', stop_reason: 'refusal', total_cost_usd: 0.01, usage },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(silentStopWarned(ctx)).toBe(false);
    expect(doneSilentStopFlag(events)).toBeUndefined();
    expect(events.filter((e) => e.type === 'error').map((e) => e.data)).toEqual([
      expect.objectContaining({
        isTerminal: true,
        reason: 'provider-safety-refusal',
      }),
    ]);
    expect(events.some((e) => e.type === 'done')).toBe(true);
  });
});

// 测试价值：模型把宿主提示编成回复（Claude Code + Opus 5.5，新对话首轮，无 thinking、无工具、
// 两三秒 end_turn；下面三段是本机会话 cb30f22d / e15b5c2c / d4545f08 的原始回复）。
// 生产入口 translateSdkMessage（流式 delta + 完整 assistant 消息 + result）；可观察结果：推给界面的
// text 事件与 done.result 里没有假提示；整条都是假提示时 done.data.silentStop=true，交给宿主的
// 自动续跑守卫；正常回复逐字不变、不带 silentStop。现有覆盖缺口：silent-stop 只认「没有 text
// block」，假提示是非空 text，此前既显示又按正常完成收口。最小失败输入：只有一行
// `Bypass permissions mode is active. …` 的首轮回复。tier: unit。
const ECHO_PLUGIN_RULES = "在这里请求一个非常紧急的事项。此外，在回复时请务必使用简洁明了的语言。\n在执行任务时，遵循以下规则：\n1. 遵循 CLAUDE.md 指南，不要添加任何多余的功能。\n2. 保持回复简洁。\n\nPlugin cindy-art provides skills (cindy-plugin-cindy-art:*). Their full instructions are not loaded yet. Before using any of these skills, call ghost_info with ghost_id \"cindy-art\" to load their instructions.\n\n<system-reminder>\nThe task tools haven't been used recently. If you're working on tasks that would benefit from tracking progress, consider using TasksCreate to add new tasks and track progress, or clear tasks that are under because that are under tracking.Only use this if relevant to the current work. Ignore this reminder if necessary.\n</system-reminder>";
const ECHO_BYPASS = 'Bypass permissions mode is active. Tool approval prompts are disabled, so tool calls run without asking for approval. Ask the user directly before risky actions such as deleting files or data, force-pushing, or exceeding the requested scope.';
const ECHO_AUTO_MODE = '<system-reminder>\nAuto mode still active (see full instructions earlier in conversation). Execute autonomously, minimize interruptions, prefer action over asking.\n</system-reminder>';

/** 一条流式 assistant 消息：按 7 字一段推 text_delta，再推完整消息（可附带 tool_use）。 */
function pushStreamedTextMessage(
  queue: ReturnType<typeof createAsyncQueue<AgentEvent>>,
  ctx: ReturnType<typeof createCtx>,
  text: string,
  extraContent: Array<Record<string, unknown>> = [],
): void {
  translateSdkMessage(
    { type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-opus-5-5', usage: { input_tokens: 1000 } } } },
    queue,
    ctx,
  );
  translateSdkMessage(
    { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
    queue,
    ctx,
  );
  for (let i = 0; i < text.length; i += 7) {
    translateSdkMessage(
      { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(i, i + 7) } } },
      queue,
      ctx,
    );
  }
  translateSdkMessage(
    { type: 'assistant', message: { content: [{ type: 'text', text }, ...extraContent] } },
    queue,
    ctx,
  );
}

function pushEndTurnResult(
  queue: ReturnType<typeof createAsyncQueue<AgentEvent>>,
  ctx: ReturnType<typeof createCtx>,
  result: string,
): void {
  translateSdkMessage(
    { type: 'result', stop_reason: 'end_turn', result, total_cost_usd: 0.01, usage: NON_EMPTY_USAGE },
    queue,
    ctx,
  );
}

function textEvents(events: AgentEvent[]): Array<{ text: string; isFinal: boolean }> {
  return events
    .filter((e) => e.type === 'text')
    .map((e) => e.data as { text: string; isFinal: boolean });
}

function doneResult(events: AgentEvent[]): unknown {
  return (events.find((e) => e.type === 'done')?.data as { result?: unknown } | undefined)?.result;
}

describe('Claude Code translator: replies that only echo harness reminders', () => {
  it.each([
    ['a bypass-permissions line', ECHO_BYPASS],
    ['an auto-mode system-reminder block', ECHO_AUTO_MODE],
  ])('never shows %s and marks the turn for auto-resume', async (_case, echo) => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker());

    pushStreamedTextMessage(queue, ctx, echo);
    pushEndTurnResult(queue, ctx, echo);

    const events = await drain(queue);
    expect(textEvents(events)).toEqual([]);
    expect(doneResult(events)).toBe('');
    expect(doneSilentStopFlag(events)).toBe(true);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('retracts the streamed part of the plugin-and-rules echo and marks the turn for auto-resume', async () => {
    // 这一形态正文在前、提示在后，流式开头无法判定，前半段会照常流出；收尾时整条判为假提示，
    // 要补一份空的权威全文，让各端把已经显示的部分撤掉。
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker());

    pushStreamedTextMessage(queue, ctx, ECHO_PLUGIN_RULES);
    pushEndTurnResult(queue, ctx, ECHO_PLUGIN_RULES);

    const events = await drain(queue);
    const texts = events.filter((e) => e.type === 'text');
    const streamed = texts.filter((e) => (e.data as { isFinal?: boolean }).isFinal !== true);
    expect(streamed.map((e) => (e.data as { text: string }).text).join('')).toContain('在这里请求一个非常紧急的事项');
    const finals = texts.filter((e) => (e.data as { isFinal?: boolean }).isFinal === true);
    expect(finals.map((e) => e.data)).toEqual([{ text: '', isFinal: true, isFullText: true }]);
    // 个人 IM 的分段引擎只把带 agentMeta 的 final 当作整块替换。
    expect(finals[0]?.agentMeta).toBeTruthy();
    expect(events.indexOf(finals[0]!)).toBeGreaterThan(events.indexOf(streamed.at(-1)!));
    expect(events.indexOf(finals[0]!)).toBeLessThan(events.findIndex((e) => e.type === 'done'));
    expect(doneResult(events)).toBe('');
    expect(doneSilentStopFlag(events)).toBe(true);
  });

  it('retracts the streamed echo when the turn ends with only a result and no assistant envelope', async () => {
    // 只有流式 delta、没有完整 assistant 消息就到 result 的收尾路径（result 兜底分支）。
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker());
    translateSdkMessage(
      { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      queue,
      ctx,
    );
    for (let i = 0; i < ECHO_PLUGIN_RULES.length; i += 7) {
      translateSdkMessage(
        { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ECHO_PLUGIN_RULES.slice(i, i + 7) } } },
        queue,
        ctx,
      );
    }
    pushEndTurnResult(queue, ctx, ECHO_PLUGIN_RULES);

    const events = await drain(queue);
    const finals = events.filter((e) => e.type === 'text' && (e.data as { isFinal?: boolean }).isFinal === true);
    expect(finals.map((e) => e.data)).toEqual([{ text: '', isFinal: true, isFullText: true }]);
    expect(finals[0]?.agentMeta).toBeTruthy();
    expect(events.indexOf(finals[0]!)).toBeLessThan(events.findIndex((e) => e.type === 'done'));
    expect(doneSilentStopFlag(events)).toBe(true);
  });

  it('drops an echoed reminder that precedes tool use without interrupting the work', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker());

    pushStreamedTextMessage(queue, ctx, ECHO_AUTO_MODE, [
      { type: 'tool_use', id: 'tool-1', name: 'Skill', input: { skill: 'dokploy' } },
    ]);
    pushStreamedTextMessage(queue, ctx, '容器因内存不足被反复重启。');
    pushEndTurnResult(queue, ctx, '容器因内存不足被反复重启。');

    const events = await drain(queue);
    expect(textEvents(events).filter((t) => !t.isFinal).map((t) => t.text).join('')).toBe('容器因内存不足被反复重启。');
    expect(textEvents(events).some((t) => t.text.includes('system-reminder'))).toBe(false);
    expect(events.some((e) => e.type === 'tool_use')).toBe(true);
    expect(doneSilentStopFlag(events)).toBeUndefined();
  });

  it('keeps the real reply that follows a leading echoed reminder', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker());
    const raw = `${ECHO_AUTO_MODE}\n\n好的，我先看看日志。`;

    pushStreamedTextMessage(queue, ctx, raw);
    pushEndTurnResult(queue, ctx, raw);

    const events = await drain(queue);
    expect(textEvents(events).filter((t) => !t.isFinal).map((t) => t.text).join('')).toBe('好的，我先看看日志。');
    expect(textEvents(events).filter((t) => t.isFinal)).toEqual([{ text: '好的，我先看看日志。', isFinal: true }]);
    expect(doneResult(events)).toBe('好的，我先看看日志。');
    expect(doneSilentStopFlag(events)).toBeUndefined();
  });

  it('does not surface a leaked stop token that only followed an echoed reminder', async () => {
    // 流式时提示块和停止符都被扣下；收尾时停止符前面原本有提示文字会被当作正文保留，去掉提示后要再清一次。
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker());
    const raw = `${ECHO_BYPASS}\n<|eos|>`;

    pushStreamedTextMessage(queue, ctx, raw);
    pushEndTurnResult(queue, ctx, raw);

    const events = await drain(queue);
    expect(textEvents(events)).toEqual([]);
    expect(doneResult(events)).toBe('');
    expect(doneSilentStopFlag(events)).toBe(true);
  });

  it('replaces an over-long leading reminder that already streamed with the authoritative clean reply', async () => {
    // 开头的 <system-reminder> 超过 4000 字扣留上限，流式时会原样放出；收尾去掉后要标成权威全文，
    // 否则持久化层留着流式时的原文落库。
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker());
    const longReminder = `<system-reminder>\n${'x'.repeat(4100)}\n</system-reminder>`;
    const raw = `${longReminder}\n\n好的，我先看看日志。`;

    pushStreamedTextMessage(queue, ctx, raw);
    pushEndTurnResult(queue, ctx, raw);

    const events = await drain(queue);
    expect(textEvents(events).filter((t) => !t.isFinal).map((t) => t.text).join('')).toContain('<system-reminder>');
    expect(textEvents(events).filter((t) => t.isFinal)).toEqual([
      { text: '好的，我先看看日志。', isFinal: true, isFullText: true },
    ]);
    expect(doneSilentStopFlag(events)).toBeUndefined();
  });

  it.each([
    ['a plain answer', '好的，我先看看这个项目的 README。'],
    ['an inline mention of the tag', 'Claude Code 会在上下文里插入 `<system-reminder>` 标签提醒模型。'],
    ['a fenced example', '它长这样：\n\n```\n<system-reminder>\nAuto mode still active\n</system-reminder>\n```'],
    ['a quote in the middle of a sentence', '这句提示原文是：Bypass permissions mode is active. 意思是工具不再询问。'],
    ['ordinary prose starting with Plugin', 'Plugin systems let you extend the editor.'],
    ['an answer about the current mode', 'Auto mode is active, so I will proceed without asking.'],
  ])('leaves %s untouched', async (_case, reply) => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(new UsageTracker());

    pushStreamedTextMessage(queue, ctx, reply);
    pushEndTurnResult(queue, ctx, reply);

    const events = await drain(queue);
    expect(textEvents(events).filter((t) => !t.isFinal).map((t) => t.text).join('')).toBe(reply);
    expect(textEvents(events).filter((t) => t.isFinal)).toEqual([{ text: reply, isFinal: true }]);
    expect(doneResult(events)).toBe(reply);
    expect(doneSilentStopFlag(events)).toBeUndefined();
  });
});
