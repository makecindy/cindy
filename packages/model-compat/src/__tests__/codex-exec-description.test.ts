import { describe, expect, it } from 'vitest';
import { compactOversizedCodexExec, normalizeProviderRequest } from '../index';

const limit = 1_048_576;
const exec = {
  type: 'custom', name: 'exec', format: { type: 'grammar', syntax: 'lark' },
  description: 'Run JavaScript code to orchestrate/compose tool calls\n'.padEnd(1_177_756, 'x'),
};
const route = { harness: 'codex', protocol: 'openai-responses', model: 'gpt-6.3-astra',
  upstreamBase: 'https://chatgpt.com/backend-api/codex' } as const;

describe('native Codex Responses tool descriptions', () => {
  it.each([route.upstreamBase, 'https://api.openai.com/v1'])('bounds custom exec on %s', upstreamBase => {
    const body = { tools: [exec], metadata: { literal: exec } };
    const result = normalizeProviderRequest(body, { ...route, upstreamBase }) as typeof body;
    expect(result.tools[0].description.length).toBeLessThan(limit);
    expect(result.tools[0].description).toContain('ALL_TOOLS');
    expect(result.tools[0].format).toBe(exec.format);
    expect(result.metadata.literal).toBe(exec);
    expect(exec.description.length).toBe(1_177_756);
    expect(compactOversizedCodexExec(result)).toBeNull();
  });

  it('handles incremental WebSocket declarations without touching tool outputs or other namespaces', () => {
    const output = { type: 'function_call_output', output: exec };
    const group = { type: 'namespace', name: 'functions', tools: [exec] };
    const other = { ...group, name: 'plugin' };
    const frame = { type: 'response.create', previous_response_id: 'prev', tools: [exec],
      input: [output, { type: 'additional_tools', tools: [group, other] }] } as const;
    const result = compactOversizedCodexExec(frame) as typeof frame;
    expect(result.tools[0].description).toContain('ALL_TOOLS');
    expect(result.input[1].tools[0].tools[0].description).toBe(result.tools[0].description);
    expect(result.input[1].tools[1]).toBe(other);
    expect(result.input[0]).toBe(output);
    expect(result.previous_response_id).toBe('prev');
    expect(group.tools[0]).toBe(exec);
  });

  it('preserves runtime instructions before the inline catalog', () => {
    const header = 'Use nested tools only. Inspect ALL_TOOLS.';
    const tool = { ...exec, description: header + '\n### `sample`\n' + exec.description };
    const result = compactOversizedCodexExec({ tools: [tool] }) as { tools: typeof exec[] };
    expect(result.tools[0].description.startsWith(header)).toBe(true);
    expect(result.tools[0].description).not.toContain('sample');
  });

  it('keeps in-limit Unicode and unrelated declarations intact', () => {
    const tools = [{ ...exec, description: '😀'.repeat(limit / 2) + 'a'.repeat(limit / 2) },
      { ...exec, name: 'edit' }, { ...exec, type: 'function' }, { ...exec, description: 'a'.repeat(limit) }];
    expect(compactOversizedCodexExec({ tools })).toBeNull();
    expect(compactOversizedCodexExec({ tools: [{ ...exec, description: 'a'.repeat(limit + 1) }] })).not.toBeNull();
    const body = { tools: [exec] };
    expect(normalizeProviderRequest(body, { ...route, upstreamBase: 'https://example.org/v1' })).toBe(body);
  });
});
