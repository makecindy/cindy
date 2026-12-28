import { describe, expect, it } from 'vitest';
import { dispatchNeedsAttention, isTaskDispatchCall, toolCallNeedsAttention } from '../taskDispatchOutcome';

const helper = 'mcp__cindy_helper__call_tool';
const delivered = { ok: true, target_session_id: 'task', wake_kind: 'resumed' };
const refused = { ok: false, errorCode: 'NOT_FOUND', data: { hint: 'Not delivered' } };

describe('task dispatch outcome', () => {
  it.each<[string, unknown, boolean]>([
    ['mcp__cindy_helper__send_to_session', {}, true],
    [helper, { name: 'send_to_session', args: {} }, true],
    [helper, JSON.stringify({ name: 'send_to_session' }), true],
    ['mcp__cindy_orca__call_tool', { name: 'create_workers' }, true],
    ['cindy_mcp_call_tool', { server: 'cindy_helper', tool: 'call_tool', args: { name: 'send_to_session' } }, true],
    [helper, { name: 'silence_current_turn' }, false],
    [helper, null, false],
    ['Bash', { command: 'ls' }, false],
  ])('recognises %s %j', (name, input, expected) => {
    expect(isTaskDispatchCall(name, input)).toBe(expected);
  });

  it.each<[string, unknown, boolean]>([
    ['a delivered receipt', delivered, false],
    ['a delivered receipt in text parts', [{ type: 'text', text: JSON.stringify(delivered) }], false],
    ['a delivered receipt after a log line', `Sent\n${JSON.stringify(delivered)}`, false],
    ['a refused receipt', refused, true],
    ['a refused receipt inside an error tag', `<tool_use_error>${JSON.stringify(refused)}</tool_use_error>`, true],
    ['a missing result', undefined, true],
    ['text without a receipt', 'timed out', true],
    ['a prompt to restore replies', { ...delivered, reply_access_prompt: true }, true],
    ['a batch with a failed part', { ok: true, results: [{ status: 'created' }, { status: 'failed' }] }, true],
    ['a batch that was created', { ok: true, results: [{ status: 'created' }] }, false],
  ])('reads %s', (_name, content, expected) => {
    expect(dispatchNeedsAttention(content)).toBe(expected);
  });

  it('ignores ordinary tool errors but keeps failures of a call whose name was left out', () => {
    expect(toolCallNeedsAttention({ toolName: 'Bash', input: { command: 'ls' }, result: 'no such file', isError: true })).toBe(false);
    expect(toolCallNeedsAttention({ toolName: helper, input: null, result: JSON.stringify(refused) })).toBe(true);
    expect(toolCallNeedsAttention({ toolName: helper, input: null, result: undefined })).toBe(false);
    expect(toolCallNeedsAttention({ toolName: helper, input: { name: 'send_to_session' }, result: JSON.stringify(delivered), isError: true })).toBe(true);
  });
});
