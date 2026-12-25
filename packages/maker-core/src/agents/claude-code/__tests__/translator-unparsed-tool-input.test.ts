import { describe, expect, it, vi } from 'vitest';

import { createAsyncQueue } from '../../shared/async-queue.js';
import { UsageTracker } from '../../shared/usage-tracker.js';
import {
  assistantBlockHasSubstance,
  isUnparsedToolInput,
  newRuntimeState,
  translateSdkMessage,
  type TurnState,
} from '../translator.js';
import type { AgentEvent } from '../../../types/events.js';

const UNPARSED_INPUT = {
  __unparsedToolInput: { raw: '{"command":"echo hi', len: 19 },
};

const PARSE_FAILURE_RESULT =
  '<tool_use_error>InputValidationError: Bash was called with input that could not be parsed as JSON.\n'
  + 'You sent (first 19 of 19 bytes): {"command":"echo hi\n'
  + 'Common causes: unescaped backslashes in file paths (use / or \\\\), unescaped control characters, or truncated output. Retry with valid JSON.</tool_use_error>';

const SCHEMA_FAILURE_RESULT =
  '<tool_use_error>InputValidationError: Bash failed due to the following issue:\n'
  + 'The parameter `command` type is expected as `string` but provided as `number`</tool_use_error>';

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

function createCtx(overrides: Record<string, unknown> = {}) {
  return {
    rt: newRuntimeState(),
    turn: createTurnState(),
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    getModel: () => 'claude-opus-4-6',
    getEffort: () => 'high' as const,
    getPermissionMode: () => 'auto' as const,
    onSessionId: vi.fn(),
    getSdkSessionId: () => undefined,
    getLogTitle: () => undefined,
    tracker: new UsageTracker(),
    ...overrides,
  };
}

async function drain(queue: ReturnType<typeof createAsyncQueue<AgentEvent>>): Promise<AgentEvent[]> {
  queue.end();
  const events: AgentEvent[] = [];
  for await (const event of queue) events.push(event);
  return events;
}

describe('Claude Code translator unparsed tool input handling', () => {
  it('detects the runtime unparsed marker and excludes it from substance checks', () => {
    expect(isUnparsedToolInput(UNPARSED_INPUT)).toBe(true);
    expect(isUnparsedToolInput({ command: 'echo hi' })).toBe(false);
    expect(isUnparsedToolInput(null)).toBe(false);
    expect(isUnparsedToolInput([UNPARSED_INPUT])).toBe(false);

    expect(assistantBlockHasSubstance({ type: 'tool_use', id: 'toolu_bad', name: 'Bash', input: UNPARSED_INPUT })).toBe(false);
    expect(assistantBlockHasSubstance({ type: 'tool_use', id: 'toolu_ok', name: 'Bash', input: { command: 'echo hi' } })).toBe(true);
    expect(assistantBlockHasSubstance({ type: 'text', text: 'hello' })).toBe(true);
    expect(assistantBlockHasSubstance({ type: 'thinking', thinking: '...' })).toBe(false);
  });

  it('drops unparsed tool_use blocks without events, counts, or callbacks', async () => {
    const onToolUseStart = vi.fn();
    const ctx = createCtx({ onToolUseStart });
    const queue = createAsyncQueue<AgentEvent>();

    translateSdkMessage(
      {
        type: 'stream_event',
        event: { type: 'message_start', message: { model: 'claude-opus-4-6', usage: { input_tokens: 10 } } },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id: 'toolu_bad', name: 'Bash', input: UNPARSED_INPUT },
          ],
        },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(events.some((event) => event.type === 'tool_use')).toBe(false);
    expect(ctx.turn.toolUses).toBe(0);
    expect(ctx.turn.sawUnparsedToolInput).toBe(true);
    expect(ctx.turn.unparsedToolUseIds?.has('toolu_bad')).toBe(true);
    expect(onToolUseStart).not.toHaveBeenCalled();
    expect(ctx.rt.toolUseIdToName.has('toolu_bad')).toBe(false);
    expect(ctx.rt.mainRequestToolUseIds.has('toolu_bad')).toBe(false);
    expect(ctx.turn.lastAssistantMsgHadSubstance).toBe(false);
    expect(ctx.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('unparsed input'),
      expect.objectContaining({ toolUseId: 'toolu_bad', rawLength: 19 }),
    );
  });

  it('defers the streaming tool start callback and skips it when the block ends unparsed', async () => {
    const onToolUseStart = vi.fn();
    const ctx = createCtx({ onToolUseStart });
    const queue = createAsyncQueue<AgentEvent>();

    translateSdkMessage(
      {
        type: 'stream_event',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_bad', name: 'Bash', input: {} } },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'stream_event',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":"echo hi' } },
      },
      queue,
      ctx,
    );
    expect(onToolUseStart).not.toHaveBeenCalled();

    translateSdkMessage(
      {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'toolu_bad', name: 'Bash', input: UNPARSED_INPUT }] },
      },
      queue,
      ctx,
    );
    translateSdkMessage({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }, queue, ctx);
    translateSdkMessage(
      {
        type: 'stream_event',
        event: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(onToolUseStart).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === 'tool_use')).toBe(false);
    expect(ctx.turn.toolUses).toBe(0);
  });

  it('still calls the streaming and final start callbacks for a complete streamed tool call', async () => {
    const onToolUseStart = vi.fn();
    const ctx = createCtx({ onToolUseStart });
    const queue = createAsyncQueue<AgentEvent>();

    translateSdkMessage(
      {
        type: 'stream_event',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_ok', name: 'Bash', input: {} } },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'stream_event',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":"echo hi"}' } },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'toolu_ok', name: 'Bash', input: { command: 'echo hi' } }] },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(ctx.turn.toolUses).toBe(1);
    expect(events.filter((event) => event.type === 'tool_use')).toHaveLength(1);
    expect(onToolUseStart).toHaveBeenNthCalledWith(1, 'toolu_ok', 'Bash', {}, undefined, true);
    expect(onToolUseStart).toHaveBeenNthCalledWith(2, 'toolu_ok', 'Bash', { command: 'echo hi' }, undefined);
  });

  it('filters the paired JSON parse validation result but keeps real schema validation failures', async () => {
    const onToolResultDone = vi.fn();
    const ctx = createCtx({ onToolResultDone });
    const queue = createAsyncQueue<AgentEvent>();

    translateSdkMessage(
      {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'toolu_bad', name: 'Bash', input: UNPARSED_INPUT }] },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_bad', is_error: true, content: PARSE_FAILURE_RESULT },
          ],
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'toolu_schema', name: 'Bash', input: { command: 123 } }] },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_schema', is_error: true, content: SCHEMA_FAILURE_RESULT },
          ],
        },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const toolResults = events.filter((event) => event.type === 'tool_result_full');
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]?.data).toMatchObject({
      toolUseId: 'toolu_schema',
      isError: true,
      fullText: SCHEMA_FAILURE_RESULT,
    });
    expect(onToolResultDone).toHaveBeenCalledTimes(1);
    expect(onToolResultDone).toHaveBeenCalledWith(
      'toolu_schema',
      SCHEMA_FAILURE_RESULT,
      undefined,
      true,
      expect.any(String),
    );
    expect(ctx.turn.toolUses).toBe(1);
  });

  it('keeps subagent tool blocks with parent_tool_use_id and filters only the unparsed subagent block', async () => {
    const onToolUseStart = vi.fn();
    const onToolResultDone = vi.fn();
    const ctx = createCtx({ onToolUseStart, onToolResultDone });
    const queue = createAsyncQueue<AgentEvent>();

    translateSdkMessage(
      {
        type: 'assistant',
        parent_tool_use_id: 'toolu_parent',
        message: {
          content: [
            { type: 'tool_use', id: 'toolu_child_ok', name: 'Read', input: { file_path: 'a.txt' } },
            { type: 'tool_use', id: 'toolu_child_bad', name: 'Bash', input: UNPARSED_INPUT },
          ],
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'user',
        parent_tool_use_id: 'toolu_parent',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_child_ok', is_error: false, content: 'ok' },
            { type: 'tool_result', tool_use_id: 'toolu_child_bad', is_error: true, content: PARSE_FAILURE_RESULT },
          ],
        },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const toolUses = events.filter((event) => event.type === 'tool_use');
    expect(toolUses).toHaveLength(1);
    expect(toolUses[0]?.data).toMatchObject({ toolUseId: 'toolu_child_ok', toolName: 'Read' });
    expect(toolUses[0]?.agentMeta).toMatchObject({ parentUuid: 'toolu_parent' });
    expect(ctx.turn.toolUses).toBe(1);
    expect(ctx.turn.sawUnparsedToolInput).toBeUndefined();
    expect(onToolUseStart).toHaveBeenCalledTimes(1);
    expect(onToolUseStart).toHaveBeenCalledWith(
      'toolu_child_ok',
      'Read',
      { file_path: 'a.txt' },
      'toolu_parent',
    );
    const toolResults = events.filter((event) => event.type === 'tool_result_full');
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]?.data).toMatchObject({ toolUseId: 'toolu_child_ok' });
    expect(onToolResultDone).toHaveBeenCalledTimes(1);
    expect(onToolResultDone).toHaveBeenCalledWith(
      'toolu_child_ok',
      'ok',
      'toolu_parent',
      false,
      expect.any(String),
    );
  });

  it('keeps successful log reads after an interrupted call with the same ID', async () => {
    const ctx = createCtx();
    const queue = createAsyncQueue<AgentEvent>();
    for (const input of [UNPARSED_INPUT, { file_path: 'log' }]) {
      translateSdkMessage({
        type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Read', input }] },
      }, queue, ctx);
      translateSdkMessage({
        type: 'user', message: { content: [
          { type: 'tool_result', tool_use_id: 'a', is_error: input === UNPARSED_INPUT, content: PARSE_FAILURE_RESULT },
        ] },
      }, queue, ctx);
    }
    expect((await drain(queue)).filter((event) => event.type === 'tool_result_full')).toHaveLength(1);
  });

  it('classifies an error result after an unparsed block as a recoverable stream interruption', async () => {
    const ctx = createCtx();
    const queue = createAsyncQueue<AgentEvent>();

    translateSdkMessage(
      {
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'msg_bad', model: 'claude-opus-4-6' } },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'toolu_bad', name: 'Bash', input: UNPARSED_INPUT }] },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_bad', is_error: true, content: PARSE_FAILURE_RESULT },
          ],
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        is_error: true,
        result: 'API Error: Server error mid-response.',
        stop_reason: 'stop_sequence',
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const error = events.find((event) => event.type === 'error');
    expect(error?.data).toMatchObject({
      reason: 'upstream-stream-interrupted',
      isTerminal: true,
    });
  });

  it('does not attribute a later request failure to an earlier unparsed tool block', async () => {
    const ctx = createCtx();
    const queue = createAsyncQueue<AgentEvent>();

    translateSdkMessage(
      {
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'msg_bad', model: 'claude-opus-4-6' } },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'toolu_bad', name: 'Bash', input: UNPARSED_INPUT }] },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_bad', is_error: true, content: PARSE_FAILURE_RESULT },
          ],
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'RECOVERED' }] },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'msg_next', model: 'claude-opus-4-6' } },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'assistant',
        error: 'api_error',
        message: { content: [{ type: 'text', text: 'HTTP 500 Internal Server Error' }] },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        is_error: true,
        result: 'API Error: 500 Internal Server Error',
        stop_reason: 'stop_sequence',
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const error = events.find((event) => event.type === 'error');
    expect(error?.data).toMatchObject({ isTerminal: true });
    expect(error?.data).not.toMatchObject({ reason: 'upstream-stream-interrupted' });
  });

  it('does not emit a stream interruption error when the runtime continues and answers', async () => {
    const ctx = createCtx();
    const queue = createAsyncQueue<AgentEvent>();

    translateSdkMessage(
      {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'toolu_bad', name: 'Bash', input: UNPARSED_INPUT }] },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'RECOVERED' }] },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        is_error: false,
        result: 'RECOVERED',
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 3 },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(events.some((event) => event.type === 'error')).toBe(false);
    expect(events.some((event) => event.type === 'tool_use')).toBe(false);
    expect(events.filter((event) => event.type === 'text').map((event) => (event.data as { text?: string }).text))
      .toEqual(['RECOVERED']);
    expect(events.some((event) => event.type === 'done')).toBe(true);
  });
});
