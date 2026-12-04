import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../../types/events.js';
import type { AcpLineTransport, AcpTransportClosed } from './line-transport.js';
import {
  normalizeTurnThoughtTokens,
  readAcpCindyRequestUsage,
  type AcpRecord,
} from './protocol.js';
import { AcpGenerationTiming, isAcpSummarizedThinkingModel } from './generation-timing.js';
import { openAcpSession } from './session.js';

function createFakeAcpSessionTransport(model = 'gemini-4-neon') {
  const lineListeners = new Set<(line: string) => void>();
  const closeListeners = new Set<(info: AcpTransportClosed) => void>();
  const prompts: Array<{ id: number | string; settle: (result: AcpRecord) => void }> = [];
  let closed = false;

  const send = (payload: AcpRecord) => {
    const line = JSON.stringify(payload);
    for (const listener of lineListeners) listener(line);
  };

  const transport: AcpLineTransport = {
    write(line: string) {
      const msg = JSON.parse(line) as AcpRecord;
      if (msg.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { promptCapabilities: {}, sessionCapabilities: {} },
          },
        });
      } else if (msg.method === 'session/new') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'sess-speed',
            configOptions: [{
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: model,
              options: [{ value: model, name: model }],
            }],
          },
        });
      } else if (msg.method === 'session/prompt') {
        const id = msg.id as number | string;
        prompts.push({
          id,
          settle: (result) => send({ jsonrpc: '2.0', id, result }),
        });
      }
    },
    onLine(listener) {
      lineListeners.add(listener);
      return () => lineListeners.delete(listener);
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const listener of closeListeners) listener({ reason: 'closed-by-client' });
    },
  };

  return {
    transport,
    prompts,
    update(update: AcpRecord) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-speed', update } });
    },
    requestPermission(id: number, toolCall: AcpRecord) {
      send({
        jsonrpc: '2.0',
        id,
        method: 'session/request_permission',
        params: {
          sessionId: 'sess-speed',
          toolCall,
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        },
      });
    },
  };
}

function collectEvents(session: { events(): AsyncIterable<AgentEvent> }): AgentEvent[] {
  const events: AgentEvent[] = [];
  void (async () => {
    for await (const event of session.events()) events.push(event);
  })();
  return events;
}

describe('ACP protocol speed helpers', () => {
  it('parses optional PromptResponse.usage.thoughtTokens / reasoningTokens and caps at outputTokens', () => {
    expect(normalizeTurnThoughtTokens({ usage: { outputTokens: 27, thoughtTokens: 25 } })).toBe(25);
    expect(normalizeTurnThoughtTokens({ usage: { outputTokens: 27, reasoningTokens: 22 } })).toBe(22);
    expect(normalizeTurnThoughtTokens({ usage: { outputTokens: 10, thoughtTokens: 30 } })).toBe(10);
    expect(normalizeTurnThoughtTokens({ usage: { outputTokens: 10 } })).toBeUndefined();
    expect(normalizeTurnThoughtTokens({ usage: { outputTokens: 10, thoughtTokens: -1 } })).toBeUndefined();
  });

  it('reads valid _meta.cindy.requestUsage and ignores malformed values', () => {
    expect(readAcpCindyRequestUsage({
      sessionUpdate: 'usage_update',
      _meta: { cindy: { requestUsage: { outputTokens: 107, thoughtTokens: 40, durationMs: 1200 } } },
    })).toEqual({ outputTokens: 107, thoughtTokens: 40, durationMs: 1200 });
    expect(readAcpCindyRequestUsage({
      sessionUpdate: 'usage_update',
      _meta: { cindy: { requestUsage: { outputTokens: 107, reasoningTokens: 35 } } },
    })).toEqual({ outputTokens: 107, thoughtTokens: 35 });
    expect(readAcpCindyRequestUsage({
      sessionUpdate: 'usage_update',
      _meta: { cindy: { requestUsage: { outputTokens: 50, thoughtTokens: 99 } } },
    })).toEqual({ outputTokens: 50, thoughtTokens: 50 });
    expect(readAcpCindyRequestUsage({
      sessionUpdate: 'usage_update',
      _meta: { cindy: { requestUsage: { outputTokens: 0 } } },
    })).toBeNull();
    expect(readAcpCindyRequestUsage({ sessionUpdate: 'usage_update', used: 100, size: 1000 })).toBeNull();
  });

  it('classifies summarized thinking models vs verbatim reasoning models', () => {
    expect(isAcpSummarizedThinkingModel('gemini-4-neon')).toBe(true);
    expect(isAcpSummarizedThinkingModel('claude-opus-4-6')).toBe(true);
    expect(isAcpSummarizedThinkingModel('openai/gpt-5.4')).toBe(true);
    expect(isAcpSummarizedThinkingModel('deepseek-reasoner')).toBe(false);
    expect(isAcpSummarizedThinkingModel('')).toBe(false);
  });
});

describe('ACP live and post-turn token speed (AcpSession production path)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Production entry: openAcpSession → send → agent_message_chunk / PromptResponse.usage → status & done events.
  // Verifies live stream tok/s, settled request speed, pure done.data.usage shape, and done.data timing/trace.
  it('emits live tokenSpeed during visible streaming and attaches settled timing/trace on done', async () => {
    let clock = 10_000;
    const fake = createFakeAcpSessionTransport('gemini-4-neon');
    const session = await openAcpSession({
      transport: fake.transport,
      cwd: '/tmp',
      clientInfo: { name: 'cindy-test', version: '0.0.1' },
      now: () => clock,
    });
    const events = collectEvents(session);

    try {
      await session.send({ type: 'user', content: 'explain rivers' });
      await vi.waitFor(() => expect(fake.prompts).toHaveLength(1));

      // First chunk after 500ms TTFT, then 16 chunks of 10 words every 200ms (~50 tok/s over 3s).
      clock = 10_500;
      const chunk = 'one two three four five six seven eight nine ten ';
      for (let i = 0; i < 16; i += 1) {
        fake.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } });
        clock += 200;
      }

      const liveSpeeds = () => events
        .filter((e) => e.type === 'status' && (e.data as AcpRecord).tokenSpeed)
        .map((e) => (e.data as { tokenSpeed: { streaming: boolean; measurement?: { latest?: { kind: string; rate: number } | null } } }).tokenSpeed);
      await vi.waitFor(() => expect(liveSpeeds().some((s) => s.measurement?.latest?.kind === 'stream')).toBe(true));
      const streamReading = liveSpeeds().find((s) => s.measurement?.latest?.kind === 'stream');
      expect(streamReading?.streaming).toBe(true);
      expect(streamReading?.measurement?.latest?.rate).toBeGreaterThan(35);
      expect(streamReading?.measurement?.latest?.rate).toBeLessThan(70);

      fake.prompts[0]!.settle({
        stopReason: 'end_turn',
        usage: { inputTokens: 1000, outputTokens: 180, cachedReadTokens: 200, cachedWriteTokens: 0, thoughtTokens: 20, totalTokens: 1380 },
      });
      await vi.waitFor(() => expect(events.at(-1)?.type).toBe('done'));

      const doneData = events.at(-1)!.data as AcpRecord;
      // Keep done.data.usage strictly as the 4 token counters for ledger/plugin compatibility.
      expect(doneData.usage).toEqual({
        inputTokens: 1000,
        outputTokens: 180,
        cacheReadTokens: 200,
        cacheCreationTokens: 0,
      });
      expect(doneData.durationMs).toBeGreaterThan(2_500);
      expect(doneData.durationMs).toBeLessThan(4_000);
      expect(doneData.turnDurationMs).toBe(clock - 10_000);
      expect(doneData.generationTrace).toMatchObject({
        requests: 1,
        reportedOutputTokens: 180,
      });
      // Final status before done publishes the settled request rate and non-streaming state.
      const lastStatus = [...events].reverse().find((e) => e.type === 'status');
      const finalSpeed = (lastStatus?.data as { tokenSpeed?: { streaming: boolean; measurement?: { latest?: { kind: string; rate: number }; average: number | null } } })?.tokenSpeed;
      expect(finalSpeed?.streaming).toBe(false);
      expect(finalSpeed?.measurement?.latest?.kind).toBe('request');
      expect(finalSpeed?.measurement?.average).toBeGreaterThan(40);
    } finally {
      await session.close();
    }
  });

  // Models a real multi-step Antigravity turn: Step 1 silent tool call settled via
  // usage_update._meta.cindy.requestUsage (no streamed chunks), followed by tool execution,
  // followed by Step 2 bursty Gemini thinking summary + visible streaming + PromptResponse.usage.
  // Verifies summary bursts do not publish bogus stream rates, tool execution is excluded,
  // and Step 1 provisional wait time is recalibrated by Step 2's measured throughput.
  it('settles multi-step turns accurately with _meta.cindy.requestUsage and summarized thinking', async () => {
    let clock = 1_000;
    const fake = createFakeAcpSessionTransport('gemini-4-neon');
    const session = await openAcpSession({
      transport: fake.transport,
      cwd: '/tmp',
      clientInfo: { name: 'cindy-test', version: '0.0.1' },
      now: () => clock,
    });
    const events = collectEvents(session);

    try {
      await session.send({ type: 'user', content: 'run tool then answer' });
      await vi.waitFor(() => expect(fake.prompts).toHaveLength(1));

      // Step 1: silent tool call after 3.6s, followed by tool_call and requestUsage while tool runs.
      clock = 4_600;
      fake.update({ sessionUpdate: 'tool_call', toolCallId: 't1', name: 'run_command', status: 'in_progress' });
      // Tool takes 10s to run, with requestUsage arriving 20ms after tool_call.
      clock = 4_620;
      fake.update({
        sessionUpdate: 'usage_update',
        used: 13_249,
        size: 1_048_576,
        _meta: { cindy: { requestUsage: { outputTokens: 107 } } },
      });
      clock = 14_600;
      fake.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });

      // Step 2: 4s wait, then bursty Gemini thinking summaries 4s apart (should NOT publish stream reading).
      clock = 18_600;
      for (let i = 0; i < 4; i += 1) {
        fake.update({
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Thinking summary burst about rainbows and refraction in water droplets.' },
        });
        clock += 4_000;
      }
      const duringThinking = events
        .filter((e) => e.type === 'status' && (e.data as AcpRecord).tokenSpeed)
        .map((e) => (e.data as { tokenSpeed: { measurement?: { latest?: { kind: string } | null } } }).tokenSpeed);
      expect(duringThinking.every((s) => s.measurement?.latest === null)).toBe(true);

      // Visible tail streams over 2s.
      const visible = 'Rainbows form when sunlight refracts and reflects inside rain droplets. ';
      for (let i = 0; i < 10; i += 1) {
        fake.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: visible } });
        clock += 200;
      }

      // Prompt ends with total 3096 output tokens (107 from Step 1 + 2989 from Step 2).
      fake.prompts[0]!.settle({
        stopReason: 'end_turn',
        usage: { inputTokens: 15_401, outputTokens: 3_096, cachedReadTokens: 11_085, cachedWriteTokens: 0, thoughtTokens: 2_793, totalTokens: 29_582 },
      });
      await vi.waitFor(() => expect(events.at(-1)?.type).toBe('done'));

      const doneData = events.at(-1)!.data as AcpRecord;
      const durationMs = doneData.durationMs as number;
      // Tool runtime (10s) must be excluded: Step 2 streamed ~18s (18_600..36_600),
      // Step 1's 107 tokens recalibrate to ~650ms -> total generation ~18.6s (well below wall clock 35.6s).
      expect(durationMs).toBeGreaterThan(17_000);
      expect(durationMs).toBeLessThan(21_000);
      expect(doneData.turnDurationMs).toBe(clock - 1_000);
      expect(doneData.generationTrace).toMatchObject({
        requests: 2,
        reportedOutputTokens: 3_096,
        reportedThinkingTokens: 2_793,
      });
      // Intermediate requestUsage omitted per-step thoughtTokens, so marks stay unfabricated (-1).
      const trace = doneData.generationTrace as { marks: Array<[number, number, number]> };
      expect(trace.marks.every((mark) => mark[1] === -1)).toBe(true);
      const finalStatusSpeed = events
        .filter((e) => e.type === 'status' && (e.data as AcpRecord).tokenSpeed)
        .map((e) => (e.data as { tokenSpeed: { trace?: { reportedThinkingTokens?: number; reportedOutputTokens?: number } } }).tokenSpeed)
        .at(-1);
      expect(finalStatusSpeed?.trace).toMatchObject({
        reportedOutputTokens: 3_096,
        reportedThinkingTokens: 2_793,
      });
    } finally {
      await session.close();
    }
  });

  // Verbatim thinking engines (e.g. DeepSeek) stream raw reasoning tokens smoothly and should
  // surface live stream tok/s right during thinking.
  it('publishes live stream tok/s during verbatim thinking for non-summarized models', async () => {
    let clock = 5_000;
    const fake = createFakeAcpSessionTransport('deepseek-reasoner');
    const session = await openAcpSession({
      transport: fake.transport,
      cwd: '/tmp',
      clientInfo: { name: 'cindy-test', version: '0.0.1' },
      now: () => clock,
    });
    const events = collectEvents(session);

    try {
      await session.send({ type: 'user', content: 'solve puzzle' });
      await vi.waitFor(() => expect(fake.prompts).toHaveLength(1));

      clock = 5_200;
      const chunk = 'step alpha beta gamma delta epsilon zeta eta theta iota ';
      for (let i = 0; i < 15; i += 1) {
        fake.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: chunk } });
        clock += 200;
      }

      const streamReadings = () => events
        .filter((e) => e.type === 'status' && (e.data as AcpRecord).tokenSpeed)
        .map((e) => (e.data as { tokenSpeed: { measurement?: { latest?: { kind: string; rate: number } | null } } }).tokenSpeed)
        .filter((s) => s.measurement?.latest?.kind === 'stream');
      await vi.waitFor(() => expect(streamReadings().length).toBeGreaterThan(0));
      expect(streamReadings().at(-1)?.measurement?.latest?.rate).toBeGreaterThan(35);

      fake.prompts[0]!.settle({
        stopReason: 'end_turn',
        usage: { inputTokens: 200, outputTokens: 160, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 150, totalTokens: 360 },
      });
      await vi.waitFor(() => expect(events.at(-1)?.type).toBe('done'));
    } finally {
      await session.close();
    }
  });

  // Generic ACP engine without _meta.cindy.requestUsage that runs an unstreamed tool call before
  // streaming a short final reply must NOT inflate post-turn durationMs by dividing all turn tokens
  // by only the final streamed step's duration.
  it('fails closed on turn durationMs when a generic ACP turn mixes unstreamed tool steps with no per-request usage', async () => {
    let clock = 2_000;
    const fake = createFakeAcpSessionTransport('generic-agent');
    const session = await openAcpSession({
      transport: fake.transport,
      cwd: '/tmp',
      clientInfo: { name: 'cindy-test', version: '0.0.1' },
      now: () => clock,
    });
    const events = collectEvents(session);

    try {
      await session.send({ type: 'user', content: 'check file' });
      await vi.waitFor(() => expect(fake.prompts).toHaveLength(1));

      // Step 1: silent tool call (no streamed text, no requestUsage).
      clock = 4_000;
      fake.update({ sessionUpdate: 'tool_call', toolCallId: 't1', name: 'Read', status: 'in_progress' });
      clock = 5_000;
      fake.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });

      // Step 2: short 2.4s reply.
      clock = 6_000;
      const chunk = 'one two three four five six seven eight nine ten ';
      for (let i = 0; i < 12; i += 1) {
        fake.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } });
        clock += 200;
      }

      fake.prompts[0]!.settle({
        stopReason: 'end_turn',
        usage: { inputTokens: 1000, outputTokens: 900, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 1900 },
      });
      await vi.waitFor(() => expect(events.at(-1)?.type).toBe('done'));

      // Live stream reading still worked during Step 2.
      const streamReadings = events
        .filter((e) => e.type === 'status' && (e.data as AcpRecord).tokenSpeed)
        .map((e) => (e.data as { tokenSpeed: { measurement?: { latest?: { kind: string } | null } } }).tokenSpeed)
        .filter((s) => s.measurement?.latest?.kind === 'stream');
      expect(streamReadings.length).toBeGreaterThan(0);

      // Post-turn durationMs is omitted so UI does not compute 900 / 2.4s = 375 tok/s.
      const doneData = events.at(-1)!.data as AcpRecord;
      expect(doneData.durationMs).toBeUndefined();
      expect(doneData.turnDurationMs).toBe(clock - 2_000);
    } finally {
      await session.close();
    }
  });

  // Production entry: openAcpSession → send → sequential same-step tool calls (Antigravity
  // delivers multi-tool responses as tool_call -> completed -> 10-80ms -> next tool_call)
  // → final visible reply + PromptResponse.usage.
  // Regression for missing post-turn durationMs & truncated generationTrace when an ACP engine
  // executes multiple tools from one LLM response one-by-one.
  it('preserves settled durationMs and full trace across sequential same-step tool calls', async () => {
    let clock = 10_000;
    const fake = createFakeAcpSessionTransport('gemini-4-neon');
    const session = await openAcpSession({
      transport: fake.transport,
      cwd: '/tmp',
      clientInfo: { name: 'cindy-test', version: '0.0.1' },
      now: () => clock,
    });
    const events = collectEvents(session);

    try {
      await session.send({ type: 'user', content: 'inspect three files' });
      await vi.waitFor(() => expect(fake.prompts).toHaveLength(1));

      // Step 1: requestUsage settles once before a batch of 3 sequential tool calls (15ms & 20ms apart).
      clock = 15_000;
      fake.update({
        sessionUpdate: 'usage_update',
        _meta: { cindy: { requestUsage: { outputTokens: 250 } } },
      });
      fake.update({ sessionUpdate: 'tool_call', toolCallId: 'call_batch_1', name: 'Read', status: 'in_progress' });
      clock = 17_500;
      fake.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_batch_1', status: 'completed' });
      clock = 17_515;
      fake.update({ sessionUpdate: 'tool_call', toolCallId: 'call_batch_2', name: 'Read', status: 'in_progress' });
      clock = 20_000;
      fake.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_batch_2', status: 'completed' });
      clock = 20_020;
      fake.update({ sessionUpdate: 'tool_call', toolCallId: 'call_batch_3', name: 'Read', status: 'in_progress' });
      clock = 22_000;
      fake.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_batch_3', status: 'completed' });

      // Step 2: 2s wait, then 3s of visible streaming (~50 tok/s).
      clock = 24_000;
      const chunk = 'one two three four five six seven eight nine ten ';
      for (let i = 0; i < 15; i += 1) {
        fake.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } });
        clock += 200;
      }

      fake.prompts[0]!.settle({
        stopReason: 'end_turn',
        usage: { inputTokens: 10_000, outputTokens: 450, cachedReadTokens: 8_000, cachedWriteTokens: 0, totalTokens: 18_450 },
      });
      await vi.waitFor(() => expect(events.at(-1)?.type).toBe('done'));

      const doneData = events.at(-1)!.data as AcpRecord;
      const durationMs = doneData.durationMs as number;
      // Tool execution (~7s) excluded; Step 1 (250 tok) + Step 2 (200 tok over 3s) ≈ 6-9s total generation.
      expect(durationMs).toBeGreaterThan(5_000);
      expect(durationMs).toBeLessThan(11_000);
      const trace = doneData.generationTrace as { durationMs: number; requests: number; speed: Array<[number, number]> };
      expect(trace.requests).toBe(2);
      const lastSpeedAt = trace.speed.at(-1)?.[0] ?? 0;
      expect(trace.durationMs).toBeGreaterThanOrEqual(lastSpeedAt);
    } finally {
      await session.close();
    }
  });

  it('handles approval between sequential tools and late requestUsage', () => {
    const chunk = 'alpha beta gamma delta epsilon zeta eta theta iota kappa ';

    // Case 1: permission approval separates two sequential tool calls from the same step.
    {
      let clock = 1_000;
      const timing = new AcpGenerationTiming('gemini-4-neon', () => clock);
      timing.beginTurn(clock);
      clock = 4_000;
      timing.observeRequestUsage({ outputTokens: 150 }, clock);
      timing.observeToolCall('t1', 'in_progress', clock);
      clock = 5_000;
      timing.observeToolCall('t1', 'completed', clock);
      // 15ms later user is prompted for tool 2 and takes 15s to approve.
      clock = 5_015;
      timing.pauseInteraction('perm-t2', clock);
      clock = 20_015;
      timing.resumeInteraction('perm-t2', clock);
      clock = 20_025;
      timing.observeToolCall('t2', 'in_progress', clock);
      clock = 21_000;
      timing.observeToolCall('t2', 'completed', clock);
      clock = 22_000;
      for (let i = 0; i < 12; i += 1) {
        timing.observeChunk('visible', chunk, clock);
        clock += 200;
      }
      const { timing: result } = timing.finishTurn(
        { inputTokens: 1_000, outputTokens: 300, cacheReadTokens: 0, cacheCreationTokens: 0 },
        undefined,
        clock,
      );
      expect(result.durationMs).toBeGreaterThan(3_000);
      expect(result.durationMs).toBeLessThan(8_000);
      expect(result.generationTrace?.requests).toBe(2);
      timing.dispose();
    }

    // Case 2: late requestUsage arriving right after tool completion or during the next sequential tool.
    for (const deliverDuringSecondTool of [false, true]) {
      let clock = 1_000;
      const timing = new AcpGenerationTiming('gemini-4-neon', () => clock);
      timing.beginTurn(clock);
      clock = 4_000;
      timing.observeToolCall('t1', 'in_progress', clock);
      clock = 5_000;
      timing.observeToolCall('t1', 'completed', clock);
      if (!deliverDuringSecondTool) {
        clock = 5_010;
        timing.observeRequestUsage({ outputTokens: 120 }, clock);
        clock = 5_020;
        timing.observeToolCall('t2', 'in_progress', clock);
      } else {
        clock = 5_015;
        timing.observeToolCall('t2', 'in_progress', clock);
        clock = 5_025;
        timing.observeRequestUsage({ outputTokens: 120 }, clock);
      }
      clock = 6_000;
      timing.observeToolCall('t2', 'completed', clock);
      clock = 7_000;
      for (let i = 0; i < 12; i += 1) {
        timing.observeChunk('visible', chunk, clock);
        clock += 200;
      }
      const { timing: result } = timing.finishTurn(
        { inputTokens: 1_000, outputTokens: 280, cacheReadTokens: 0, cacheCreationTokens: 0 },
        undefined,
        clock,
      );
      expect(result.durationMs).toBeGreaterThan(3_000);
      expect(result.durationMs).toBeLessThan(8_000);
      expect(result.generationTrace?.requests).toBe(2);
      timing.dispose();
    }
  });

  it.each([900, 200, undefined])(
    'preserves the streamed trace after an unpaired tool step (final output: %s)',
    async (outputTokens) => {
      let clock = 1_000;
      const fake = createFakeAcpSessionTransport();
      const session = await openAcpSession({
        transport: fake.transport,
        cwd: '/tmp',
        clientInfo: { name: 'cindy-test', version: '0.0.1' },
        now: () => clock,
      });
      const events = collectEvents(session);

      try {
        await session.send({ type: 'user', content: 'inspect two files' });
        await vi.waitFor(() => expect(fake.prompts).toHaveLength(1));

        clock = 4_000;
        fake.update({ sessionUpdate: 'usage_update', _meta: { cindy: { requestUsage: { outputTokens: 200 } } } });
        fake.update({ sessionUpdate: 'tool_call', toolCallId: 'settled', status: 'in_progress' });
        clock = 5_000;
        fake.update({ sessionUpdate: 'tool_call_update', toolCallId: 'settled', status: 'completed' });
        clock = 7_000;
        fake.update({ sessionUpdate: 'tool_call', toolCallId: 'unpaired', status: 'in_progress' });
        clock = 8_000;
        fake.update({ sessionUpdate: 'tool_call_update', toolCallId: 'unpaired', status: 'completed' });

        clock = 9_000;
        const chunk = 'alpha beta gamma delta epsilon zeta eta theta iota kappa ';
        for (let index = 0; index < 15; index += 1) {
          fake.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } });
          clock += 200;
        }
        fake.prompts[0]!.settle({
          stopReason: 'end_turn',
          ...(outputTokens !== undefined && {
            usage: { inputTokens: 1_000, outputTokens, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 1_000 + outputTokens },
          }),
        });
        await vi.waitFor(() => expect(events.at(-1)?.type).toBe('done'));

        const doneData = events.at(-1)!.data as AcpRecord;
        expect(doneData.durationMs).toBeUndefined();
        const trace = doneData.generationTrace as { durationMs: number; requests: number; speed: Array<[number, number]> };
        expect(trace.requests).toBe(1);
        const lastSpeedAt = trace.speed.at(-1)?.[0] ?? 0;
        expect(lastSpeedAt).toBeGreaterThan(3_000);
        expect(trace.durationMs).toBeGreaterThanOrEqual(lastSpeedAt);
      } finally {
        await session.close();
      }
    },
  );

  // Excludes human permission approval wait from generation time and invalidates on host suspend gap.
  it('excludes permission waits and invalidates speed after a suspend clock gap', () => {
    let clock = 1_000;
    const onInvalidated = vi.fn();
    const timing = new AcpGenerationTiming('deepseek-reasoner', () => clock, onInvalidated);
    timing.beginTurn(clock);
    const chunk = 'alpha beta gamma delta epsilon zeta eta theta iota kappa ';
    for (let i = 0; i < 12; i += 1) {
      clock += 200;
      timing.observeChunk('visible', chunk, clock);
    }
    // Pause for a 60s user permission approval (heartbeat stops during pause so this is NOT a suspend gap).
    expect(timing.pauseInteraction('perm-1', clock)).toBe(true);
    clock += 60_000;
    timing.resumeInteraction('perm-1', clock);
    // Stream 1 more second after approval.
    for (let i = 0; i < 5; i += 1) {
      clock += 200;
      timing.observeChunk('visible', chunk, clock);
    }
    const result = timing.finishTurn(
      { inputTokens: 500, outputTokens: 170, cacheReadTokens: 0, cacheCreationTokens: 0 },
      0,
      clock,
    );
    expect(result.timing.durationMs).toBeGreaterThan(2_500);
    expect(result.timing.durationMs).toBeLessThan(5_000);
    expect(result.timing.turnDurationMs).toBeGreaterThan(60_000);

    // Next turn: sudden 45s clock jump while unpaused invalidates speed (host sleep).
    timing.beginTurn(clock);
    for (let i = 0; i < 5; i += 1) {
      clock += 200;
      timing.observeChunk('visible', chunk, clock);
    }
    clock += 45_000;
    timing.observeChunk('visible', chunk, clock);
    expect(onInvalidated).toHaveBeenCalledOnce();
    timing.observeChunk('visible', chunk, clock);
    expect(onInvalidated).toHaveBeenCalledOnce();
    const status = timing.statusData({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }, clock);
    expect(status.generationReliable).toBe(false);
    expect(status.tokenSpeed).toBeUndefined();
    const suspended = timing.finishTurn(
      { inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheCreationTokens: 0 },
      undefined,
      clock,
    );
    expect(suspended.timing.durationMs).toBeUndefined();
    expect(suspended.timing.generationTrace).toBeUndefined();
    timing.dispose();
  });

  // Production entry: AcpGenerationTiming / openAcpSession → done event generationTrace.
  // Bug basis: multi-step ACP turns without per-request thoughtTokens (or with unpaired steps / equal finalOutput)
  // discarded PromptResponse.usage.thoughtTokens / reasoningTokens, leaving plugin models without reasoning share.
  // Gap: earlier multi-step tests did not assert reportedThinkingTokens or unpaired/per-request-split combinations.
  // Minimal failing inputs: (1) generic unpaired tool turn with reasoningTokens, (2) per-step thoughtTokens split,
  // (3) finalOutput === settledRequestOutput with turn thoughtTokens. Tier: unit.
  it('preserves whole-turn reasoning summary for unpaired and equal-output ACP turns, and per-step marks when complete', async () => {
    const chunk = 'alpha beta gamma delta epsilon zeta eta theta iota kappa ';

    // 1. Generic ACP multi-step turn (unpaired silent tool + streamed reply) reporting reasoningTokens.
    {
      let clock = 2_000;
      const fake = createFakeAcpSessionTransport('deepseek-reasoner');
      const session = await openAcpSession({
        transport: fake.transport,
        cwd: '/tmp',
        clientInfo: { name: 'cindy-test', version: '0.0.1' },
        now: () => clock,
      });
      const events = collectEvents(session);
      try {
        await session.send({ type: 'user', content: 'run tool then reply' });
        await vi.waitFor(() => expect(fake.prompts).toHaveLength(1));
        clock = 4_000;
        fake.update({ sessionUpdate: 'tool_call', toolCallId: 't1', name: 'Read', status: 'in_progress' });
        clock = 5_000;
        fake.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
        clock = 6_000;
        for (let i = 0; i < 12; i += 1) {
          fake.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } });
          clock += 200;
        }
        fake.prompts[0]!.settle({
          stopReason: 'end_turn',
          usage: { inputTokens: 1_000, outputTokens: 900, cachedReadTokens: 0, cachedWriteTokens: 0, reasoningTokens: 630, totalTokens: 1_900 },
        });
        await vi.waitFor(() => expect(events.at(-1)?.type).toBe('done'));
        const doneData = events.at(-1)!.data as AcpRecord;
        expect(doneData.durationMs).toBeUndefined();
        expect(doneData.generationTrace).toMatchObject({
          requests: 2,
          reportedOutputTokens: 900,
          reportedThinkingTokens: 630,
        });
      } finally {
        await session.close();
      }
    }

    // 2. Multi-step ACP turn where every step reports per-request thoughtTokens keeps per-step marks (no summary duplicate).
    {
      let clock = 1_000;
      const timing = new AcpGenerationTiming('gemini-4-neon', () => clock);
      timing.beginTurn(clock);
      clock = 3_000;
      timing.observeRequestUsage({ outputTokens: 100, thoughtTokens: 60 }, clock);
      timing.observeToolCall('t1', 'in_progress', clock);
      clock = 4_000;
      timing.observeToolCall('t1', 'completed', clock);
      clock = 5_000;
      for (let i = 0; i < 10; i += 1) {
        timing.observeChunk('visible', chunk, clock);
        clock += 200;
      }
      const { timing: result } = timing.finishTurn(
        { inputTokens: 500, outputTokens: 300, cacheReadTokens: 0, cacheCreationTokens: 0 },
        180,
        clock,
      );
      expect(result.generationTrace?.marks.map((m) => m[1])).toEqual([60, 120]);
      expect(result.generationTrace?.reportedOutputTokens).toBe(300);
      expect(result.generationTrace?.reportedThinkingTokens).toBeUndefined();
      timing.dispose();
    }

    // 3. Turn ending with finalOutput === settledRequestOutput still preserves whole-turn thoughtTokens.
    {
      let clock = 1_000;
      const timing = new AcpGenerationTiming('gemini-4-neon', () => clock);
      timing.beginTurn(clock);
      clock = 3_000;
      timing.observeRequestUsage({ outputTokens: 200 }, clock);
      const { timing: result } = timing.finishTurn(
        { inputTokens: 500, outputTokens: 200, cacheReadTokens: 0, cacheCreationTokens: 0 },
        150,
        clock,
      );
      expect(result.generationTrace).toMatchObject({
        requests: 1,
        reportedOutputTokens: 200,
        reportedThinkingTokens: 150,
      });
      timing.dispose();
    }
  });
});
