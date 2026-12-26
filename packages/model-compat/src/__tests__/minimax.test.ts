import { expect, it } from 'vitest';
import { normalizeMiniMaxResponsesRequest } from '../providers/minimax';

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
