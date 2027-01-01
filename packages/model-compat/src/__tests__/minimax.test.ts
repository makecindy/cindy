import { expect, it } from 'vitest';
import { deduplicateResponsesToolDeclarations } from '../cindy/replayed-tool-declarations';
import { normalizeMiniMaxResponsesRequest } from '../providers/minimax';

it('only removes replay declarations shadowed by the current Responses catalog', () => {
  const current = { type: 'custom', name: 'exec', description: 'current' };
  const stale = { ...current, description: 'stale' };
  const otherType = { type: 'function', name: 'exec' };
  const otherNamespace = { type: 'namespace', name: 'sandbox', tools: [stale] };
  const historyOnly = { type: 'function', name: 'prior' };
  const tools = [current];
  const inline = { type: 'additional_tools', role: 'developer', tools: [
    stale, otherType, otherNamespace, { type: 'namespace', name: 'functions', tools: [stale, historyOnly] },
  ] };
  const later = { type: 'additional_tools', tools: [historyOnly] };
  const call = { type: 'custom_tool_call', name: 'exec', call_id: 'one', input: 'old' };
  const output = { type: 'custom_tool_call_output', call_id: 'one', output: 'result' };
  const input = [inline, call, output, later];
  const result = deduplicateResponsesToolDeclarations({ tools, input }, 'request');
  expect(result).toEqual({ tools, input: [
    { ...inline, tools: [otherType, otherNamespace, { type: 'namespace', name: 'functions', tools: [historyOnly] }] },
    call, output, later,
  ] });
  expect(result?.tools).toBe(tools);
  expect(inline.tools[0]).toBe(stale);
  expect(deduplicateResponsesToolDeclarations(result!, 'request')).toBeNull();
  expect(deduplicateResponsesToolDeclarations({ input }, 'request')).toBeNull();
});

it('keeps current MiniMax tool schemas when replaying a Codex incremental catalog', () => {
  const followup = { type: 'function', name: 'followup_task' };
  const collab = (tools: unknown[]) => ({ type: 'namespace', name: 'collaboration', tools });
  const inline = (tools: unknown[]) => ({ type: 'additional_tools', role: 'developer', tools });
  const bare = { type: 'function', name: 'collaboration__followup_task' };
  const custom = { type: 'custom', name: 'followup_task' };
  const historical = { type: 'function', name: 'historical' };
  const replay = { type: 'function_call', namespace: 'collaboration', name: 'followup_task', call_id: 'one' };
  const tools = [collab([{ ...followup, description: 'current' }]), { type: 'custom', name: 'exec' }];
  const body = { tools, input: [
    inline([collab([followup, historical])]), replay,
    inline([{ type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'exec' }] },
      bare, collab([followup, custom, historical])]),
  ] };
  const normalized = normalizeMiniMaxResponsesRequest(body);
  expect(normalized).toEqual({ tools, input: [inline([]), replay, inline([bare, collab([custom, historical])])] });
  expect(normalizeMiniMaxResponsesRequest(normalized!)).toBeNull();
  expect(body.input).toHaveLength(3);
});
