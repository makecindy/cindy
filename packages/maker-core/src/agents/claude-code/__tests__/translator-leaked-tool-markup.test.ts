import { describe, expect, it, vi } from 'vitest';

import { createAsyncQueue } from '../../shared/async-queue.js';
import { UsageTracker } from '../../shared/usage-tracker.js';
import { detectLeakedToolCallMarkup } from '../../shared/leaked-tool-markup.js';
import {
  newRuntimeState,
  translateSdkMessage,
  type TurnState,
} from '../translator.js';
import type { AgentEvent } from '../../../types/events.js';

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
    getModel: () => 'codex/gpt-5.5',
    getEffort: () => 'high' as const,
    getPermissionMode: () => 'auto' as const,
    onSessionId: vi.fn(),
    getSdkSessionId: () => undefined,
    getLogTitle: () => undefined,
    tracker,
    getModelContextWindow: () => 272_000,
  };
}

async function drain(queue: ReturnType<typeof createAsyncQueue<AgentEvent>>): Promise<AgentEvent[]> {
  queue.end();
  const events: AgentEvent[] = [];
  for await (const event of queue) events.push(event);
  return events;
}

const CLASS_B_LEAK =
  'invoke name="Bash">\n<parameter name="command">python -c "import re; print(re.sub(r\'(\\d{4})\', lambda m: m.group(1), \'x\'))"</parameter>\n';

const NON_EMPTY_USAGE = { input_tokens: 1200, output_tokens: 340 };

const B = '\uFF5C\uFF5C';
const DSML_LEAK_SINGLE_PARAM =
  ` <${B}DSML${B} calls>\n<${B}DSML${B} invoke name="Bash">\n<${B}DSML${B} parameter name="command" string="true">cd <WORKDIR> && ls -la</${B}DSML${B} parameter>\n</${B}DSML${B} invoke>\n</${B}DSML${B} calls>`;
const DSML_LEAK_WITH_PROSE =
  ` 我看看 <PROJECT> Web 端现在是怎么部署的,才能给出靠谱的自动更新方案。\n\n<${B}DSML${B} calls>\n<${B}DSML${B} invoke name="Skill">\n<${B}DSML${B} parameter name="skill" string="true">claude-api</${B}DSML${B} parameter>\n</${B}DSML${B} invoke>\n</${B}DSML${B} calls>`;
const DSML_LEAK_MULTI_PARAM =
  `证书替换那步已经完成了。中断在**dry-run 验证**这一步。\n\n<${B}DSML${B} calls>\n<${B}DSML${B} invoke name="exec">\n<${B}DSML${B} parameter name="command" string="true">ssh -o ConnectTimeout=20 <HOST> 'cat /tmp/dryrun.log 2>&1 | tail -40' 2>&1</${B}DSML${B} parameter>\n<${B}DSML${B} parameter name="cwd" string="true"><WORKDIR></${B}DSML${B} parameter>\n</${B}DSML${B} invoke>\n</${B}DSML${B} calls>`;
const DSML_LEAK_CLOSING_TAIL =
  `No output — maybe network blocked for api.github.com, or python parsing failed silently. Let's check raw output.</${B}DSML${B} parameter>\n</${B}DSML${B} invoke>\n</${B}DSML${B} calls>`;
const DSML_LEAK_SINGLE_BAR =
  '<\uFF5CDSML\uFF5Ctool_calls>\n<\uFF5CDSML\uFF5Cinvoke name="exec">\n<\uFF5CDSML\uFF5Cparameter name="input" string="true">ls</\uFF5CDSML\uFF5Cparameter>\n</\uFF5CDSML\uFF5Cinvoke>\n</\uFF5CDSML\uFF5Ctool_calls>';

function pushMessageStart(queue: ReturnType<typeof createAsyncQueue<AgentEvent>>, ctx: ReturnType<typeof createCtx>): void {
  translateSdkMessage(
    {
      type: 'stream_event',
      event: { type: 'message_start', message: { model: 'codex/gpt-5.5', usage: { input_tokens: 1200 } } },
    },
    queue,
    ctx,
  );
}

function pushResult(
  queue: ReturnType<typeof createAsyncQueue<AgentEvent>>,
  ctx: ReturnType<typeof createCtx>,
  resultText?: string,
): void {
  translateSdkMessage(
    {
      type: 'result',
      stop_reason: 'end_turn',
      total_cost_usd: 0.01,
      usage: NON_EMPTY_USAGE,
      modelUsage: {
        'codex/gpt-5.5': { inputTokens: 1200, outputTokens: 340, costUSD: 0.01, contextWindow: 272_000 },
      },
      ...(resultText !== undefined ? { result: resultText } : {}),
    },
    queue,
    ctx,
  );
}

describe('detectLeakedToolCallMarkup (#2518, narrowed)', () => {
  it('hits on class B: line-start bare invoke opener followed by a parameter line', () => {
    expect(detectLeakedToolCallMarkup(CLASS_B_LEAK)).toEqual({ category: 'invoke-with-parameter' });
  });

  it('hits when the parameter opener also lost its "<"', () => {
    expect(
      detectLeakedToolCallMarkup('invoke name="Bash">\nparameter name="command">ls</parameter>'),
    ).toEqual({ category: 'invoke-with-parameter' });
  });

  it('does not hit on the complete "<invoke" form (SDK-parseable, outside observed class B)', () => {
    expect(
      detectLeakedToolCallMarkup('<invoke name="Bash">\n<parameter name="command">ls</parameter>'),
    ).toBeNull();
  });

  it('does not hit on plain English discussion of invoke/parameter', () => {
    expect(
      detectLeakedToolCallMarkup(
        'You can invoke the function with a parameter name of your choosing; invoke it twice.',
      ),
    ).toBeNull();
  });

  it('does not hit on a lone bare invoke line without any parameter line after it', () => {
    expect(detectLeakedToolCallMarkup('invoke name="Bash"> and nothing else here')).toBeNull();
  });

  it('does not hit on a lone parameter line without a preceding bare invoke line', () => {
    expect(detectLeakedToolCallMarkup('<parameter name="command">ls</parameter> appears alone')).toBeNull();
  });

  it('does not hit when the parameter line precedes the bare invoke line', () => {
    expect(
      detectLeakedToolCallMarkup('<parameter name="command">ls</parameter>\ninvoke name="Bash">'),
    ).toBeNull();
  });

  it('does not hit on mid-line mentions (inline code span demos)', () => {
    expect(
      detectLeakedToolCallMarkup(
        '标记形如 `invoke name="Bash">` 与 `<parameter name="command">`,注意顺序。',
      ),
    ).toBeNull();
    expect(
      detectLeakedToolCallMarkup(
        '标记语法是 `invoke name="Bash">\n<parameter name="command">ls</parameter>` 这样的形状。',
      ),
    ).toBeNull();
  });

  it('does not hit on escaped demonstrations (\\invoke / &lt;invoke)', () => {
    expect(
      detectLeakedToolCallMarkup('\\invoke name="Bash">\n<parameter name="command">ls</parameter>'),
    ).toBeNull();
    expect(
      detectLeakedToolCallMarkup('&lt;invoke name="Bash">\n<parameter name="command">ls</parameter>'),
    ).toBeNull();
  });

  it('does not hit on uppercase variants (canonical wire markup is lowercase)', () => {
    expect(
      detectLeakedToolCallMarkup('INVOKE NAME="Bash">\n<PARAMETER NAME="command">ls</PARAMETER>'),
    ).toBeNull();
  });

  it('hits when the bare markers start lines mid-response', () => {
    expect(
      detectLeakedToolCallMarkup(`我来执行:\n${CLASS_B_LEAK}以上。`),
    ).toEqual({ category: 'invoke-with-parameter' });
  });

  it('does not hit when a bare invoke word and a name= fragment sit on separate lines (Codex review)', () => {
    const split = [
      'Two words to know here:',
      'invoke',
      'name="Bash"> is what the opener looks like once fixed.',
      'And the second one:',
      'parameter',
      'name="command"> follows it.',
    ].join('\n');
    expect(detectLeakedToolCallMarkup(split)).toBeNull();
  });

  it('does not hit when only the closing ">" is pushed to the next line', () => {
    const wrapped = ['invoke name="Bash"', '>', 'parameter name="command"', '>'].join('\n');
    expect(detectLeakedToolCallMarkup(wrapped)).toBeNull();
  });

  it('still hits when the one-line signatures use tabs as the separator', () => {
    const tabbed = ['invoke\tname="Bash">', 'parameter\tname="command">ls</parameter>'].join('\n');
    expect(detectLeakedToolCallMarkup(tabbed)).toEqual({ category: 'invoke-with-parameter' });
  });

  it.each([
    ['single parameter, double fullwidth bar', DSML_LEAK_SINGLE_PARAM],
    ['leading prose before the block', DSML_LEAK_WITH_PROSE],
    ['multiple parameters', DSML_LEAK_MULTI_PARAM],
    ['single fullwidth bar without spaces (codex form)', DSML_LEAK_SINGLE_BAR],
  ])('hits on a leaked DSML invoke block: %s (#5304)', (_label, text) => {
    expect(detectLeakedToolCallMarkup(text)).toEqual({ category: 'dsml-invoke-with-parameter' });
  });

  it('hits on a DSML closing-tag tail when the block was split across messages (#5304 sample 4)', () => {
    expect(detectLeakedToolCallMarkup(DSML_LEAK_CLOSING_TAIL)).toEqual({ category: 'dsml-closing-tail' });
  });

  it('does not hit on prose that merely mentions DSML or fullwidth bars', () => {
    expect(
      detectLeakedToolCallMarkup(
        'DeepSeek 的 DSML 标记形如 ｜DSML｜,中转层应把它转换成结构化 tool_use;这里只是讨论,没有调用块。',
      ),
    ).toBeNull();
  });

  it('does not hit on a lone DSML invoke opener without a parameter opener after it', () => {
    expect(detectLeakedToolCallMarkup(`<${B}DSML${B} invoke name="Bash">\n然后就没有下文了,这只是一句解释。`)).toBeNull();
  });

  it('does not hit on ASCII-pipe lookalikes (not the observed wire bytes)', () => {
    expect(
      detectLeakedToolCallMarkup('<||DSML|| invoke name="Bash">\n<||DSML|| parameter name="command" string="true">ls</||DSML|| parameter>'),
    ).toBeNull();
  });

  it('does not hit on very short text', () => {
    expect(detectLeakedToolCallMarkup('invoke n')).toBeNull();
  });
});

describe('Claude Code translator leaked tool markup guard (#2518)', () => {
  it('emits a terminal malformed-tool-markup error but keeps Done + done for usage accounting', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushMessageStart(queue, ctx);
    translateSdkMessage(
      { type: 'assistant', message: { content: [{ type: 'text', text: CLASS_B_LEAK }] } },
      queue,
      ctx,
    );
    pushResult(queue, ctx);

    const events = await drain(queue);
    const err = events.find((e) => e.type === 'error');
    expect(err?.data).toMatchObject({ reason: 'malformed-tool-markup', isTerminal: true });
    expect(events.some((e) => e.type === 'done')).toBe(true);
    expect(
      events.some((e) => e.type === 'status' && (e.data as { status?: string }).status === 'Done'),
    ).toBe(true);
    const warn = (ctx.log.warn as ReturnType<typeof vi.fn>).mock.calls.find(([m]) =>
      String(m).includes('leaked malformed tool-call markup'),
    );
    expect(warn).toBeDefined();
    expect(JSON.stringify(warn?.[1])).not.toContain('parameter name=');
  });

  it('emits the same terminal error for a leaked DSML block (#5304)', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushMessageStart(queue, ctx);
    translateSdkMessage(
      { type: 'assistant', message: { content: [{ type: 'text', text: DSML_LEAK_WITH_PROSE }] } },
      queue,
      ctx,
    );
    pushResult(queue, ctx);

    const events = await drain(queue);
    const err = events.find((e) => e.type === 'error');
    expect(err?.data).toMatchObject({ reason: 'malformed-tool-markup', isTerminal: true });
    expect(events.some((e) => e.type === 'done')).toBe(true);
    const warn = (ctx.log.warn as ReturnType<typeof vi.fn>).mock.calls.find(([m]) =>
      String(m).includes('leaked malformed tool-call markup'),
    );
    expect(warn?.[1]).toMatchObject({ category: 'dsml-invoke-with-parameter' });
    expect(JSON.stringify(warn?.[1])).not.toContain('DSML');
  });

  it('aggregates streaming text deltas for detection', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushMessageStart(queue, ctx);
    const half = Math.floor(CLASS_B_LEAK.length / 2);
    for (const chunk of [CLASS_B_LEAK.slice(0, half), CLASS_B_LEAK.slice(half)]) {
      translateSdkMessage(
        {
          type: 'stream_event',
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text: chunk } },
        },
        queue,
        ctx,
      );
    }
    pushResult(queue, ctx);

    const events = await drain(queue);
    expect(events.find((e) => e.type === 'error')?.data).toMatchObject({
      reason: 'malformed-tool-markup',
      isTerminal: true,
    });
  });

  it('does not flag a normal text turn', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushMessageStart(queue, ctx);
    translateSdkMessage(
      { type: 'assistant', message: { content: [{ type: 'text', text: '正常回答:用 `(\\d{4})` 匹配年份即可。' }] } },
      queue,
      ctx,
    );
    pushResult(queue, ctx);

    const events = await drain(queue);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events.some((e) => e.type === 'done')).toBe(true);
  });

  it('does not flag any turn that carried a structured tool_use (narrowed trigger)', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushMessageStart(queue, ctx);
    translateSdkMessage(
      {
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: CLASS_B_LEAK },
            { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/tmp/a' } },
          ],
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      { type: 'assistant', message: { content: [{ type: 'text', text: `读完了。\n${CLASS_B_LEAK}` }] } },
      queue,
      ctx,
    );
    pushResult(queue, ctx);

    const events = await drain(queue);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events.some((e) => e.type === 'done')).toBe(true);
  });

  it('does not flag fenced markup discussion before a structured tool call', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushMessageStart(queue, ctx);
    translateSdkMessage(
      {
        type: 'assistant',
        message: {
          content: [
            {
              type: 'text',
              text: `先解释一下这条被截断的调用长什么样:\n\`\`\`\n${CLASS_B_LEAK}\`\`\`\n现在实际执行。`,
            },
            { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/tmp/a' } },
          ],
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      { type: 'assistant', message: { content: [{ type: 'text', text: '读完了,内容正常。' }] } },
      queue,
      ctx,
    );
    pushResult(queue, ctx);

    const events = await drain(queue);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('flags a leak only present in a mismatched result body on a zero-tool turn (Greptile review)', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushMessageStart(queue, ctx);
    translateSdkMessage(
      { type: 'assistant', message: { content: [{ type: 'text', text: '我马上执行。' }] } },
      queue,
      ctx,
    );
    pushResult(queue, ctx, `完全错位的最终正文:\n${CLASS_B_LEAK}`);

    const events = await drain(queue);
    expect(
      events.some((e) => e.type === 'text' && String((e.data as { text?: string }).text).includes('invoke')),
    ).toBe(false);
    expect(events.find((e) => e.type === 'error')?.data).toMatchObject({
      reason: 'malformed-tool-markup',
      isTerminal: true,
    });
  });

  it('flags a leak that only exists in the unstreamed result tail (Greptile review)', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushMessageStart(queue, ctx);
    const preamble = '我来执行这一步。\n';
    translateSdkMessage(
      { type: 'assistant', message: { content: [{ type: 'text', text: preamble }] } },
      queue,
      ctx,
    );
    pushResult(queue, ctx, `${preamble}${CLASS_B_LEAK}`);

    const events = await drain(queue);
    expect(
      events.some((e) => e.type === 'text' && (e.data as { text?: string }).text === CLASS_B_LEAK),
    ).toBe(true);
    expect(events.find((e) => e.type === 'error')?.data).toMatchObject({
      reason: 'malformed-tool-markup',
      isTerminal: true,
    });
  });

  it('does not flag when the user interrupted the turn', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushMessageStart(queue, ctx);
    translateSdkMessage(
      { type: 'assistant', message: { content: [{ type: 'text', text: CLASS_B_LEAK }] } },
      queue,
      ctx,
    );
    ctx.turn.interruptRequested = true;
    pushResult(queue, ctx);

    const events = await drain(queue);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });
});
