import { describe, expect, it } from 'vitest';
import { createCodexResponsesCompatibilityAdapter, normalizeRepeatedResponseToolCallIds, prepareResponsesCompatibility } from '../index';

const input = [
  { type: 'custom_tool_call', name: 'exec', id: 'ctc_1', call_id: 'one', input: 'text("你好")' },
  { type: 'custom_tool_call', name: 'apply_patch', id: 'ctc_2', call_id: 'two', input: 'patch' },
  { type: 'custom_tool_call_output', id: 'ctco_2', call_id: 'two', output: 'saved' },
  { type: 'custom_tool_call_output', id: 'ctco_1', call_id: 'one', output: 'ok' },
  { type: 'message', role: 'user', content: 'continue' },
];

describe('Codex history on turns without tools', () => {
  it.each([{}, { tools: [] }])('converts only the history on a functions-only route with %j', tools => {
    const request = { ...tools, tool_choice: 'none', input };
    const original = structuredClone(request);
    const adapter = createCodexResponsesCompatibilityAdapter();
    const result = adapter.adaptRequest(request, 1, undefined, false, { customTools: 'functions' }) ?? request;
    expect(JSON.stringify(result)).toBe(JSON.stringify({ ...request, input: [
      { type: 'function_call', name: 'exec', id: 'fc_1', call_id: 'one', arguments: JSON.stringify({ input: 'text("你好")' }) },
      { type: 'function_call', name: 'apply_patch', id: 'fc_2', call_id: 'two', arguments: '{"input":"patch"}' },
      { type: 'function_call_output', id: 'fco_2', call_id: 'two', output: 'saved' },
      { type: 'function_call_output', id: 'fco_1', call_id: 'one', output: 'ok' },
      input[4],
    ] }));
    expect(request).toEqual(original);
    expect(adapter.createResponseTransform(1, { contentType: 'application/json', contentEncoding: '' })).toBeNull();
  });

  it('preserves history on native routes and keeps unrelated outputs untouched', () => {
    const body = { input };
    expect(prepareResponsesCompatibility(body, { customTools: 'native' }).body).toBe(body);
    const unmatched = { type: 'custom_tool_call_output', call_id: 'missing', output: 'orphan' };
    const prepared = prepareResponsesCompatibility({ input: [...input, unmatched] }, { customTools: 'functions' });
    expect(prepared.body).toMatchObject({ input: [
      { type: 'function_call' }, { type: 'function_call' }, { type: 'function_call_output' },
      { type: 'function_call_output' }, input[4], unmatched,
    ] });
    expect(prepared.needsResponseTransform).toBe(false);
  });

  it.each(['native', 'functions'] as const)('uses the route namespace policy for history (%s)', namespaceTools => {
    const entry = { type: 'custom_tool_call', namespace: 'files', name: 'write', call_id: 'edit', input: 'data' };
    const output = { type: 'custom_tool_call_output', call_id: 'edit', output: 'done' };
    const prepared = prepareResponsesCompatibility({ input: [entry, output] }, { namespaceTools, customTools: 'functions' });
    const identity = namespaceTools === 'functions' ? { name: 'files__write' } : { namespace: 'files', name: 'write' };
    expect(prepared.body).toEqual({ input: [
      { type: 'function_call', ...identity, arguments: '{"input":"data"}', call_id: 'edit' },
      { ...output, type: 'function_call_output' },
    ] });
  });

  it.each(['native', 'functions'] as const)('preserves names across repeated IDs with %s namespaces', namespaceTools => {
    const repeated = { input: [
      { ...input[0], namespace: 'test', call_id: 'call_0' },
      { ...input[3], call_id: 'call_0' },
      { ...input[1], namespace: 'files', call_id: 'call_0' },
      { ...input[2], call_id: 'call_0' },
    ] };
    const policy = { namespaceTools, customTools: 'functions' } as const;
    const adapted = prepareResponsesCompatibility(repeated, policy).body as Record<string, unknown>;
    const names = namespaceTools === 'functions' ? ['test__exec', 'files__apply_patch'] : ['exec', 'apply_patch'];
    expect(adapted.input).toMatchObject([
      { type: 'function_call', name: names[0], call_id: 'call_0', arguments: JSON.stringify({ input: input[0].input }) },
      { type: 'function_call_output', call_id: 'call_0', output: 'ok' },
      { type: 'function_call', name: names[1], call_id: 'call_0', arguments: '{"input":"patch"}' },
      { type: 'function_call_output', call_id: 'call_0', output: 'saved' },
    ]);
    const normalizedBefore = normalizeRepeatedResponseToolCallIds(repeated);
    const normalizedAfter = normalizeRepeatedResponseToolCallIds(adapted);
    expect(normalizedBefore).not.toBeNull();
    expect(normalizedAfter?.input).toMatchObject([
      { name: names[0], call_id: 'call_0' },
      { call_id: 'call_0', output: 'ok' },
      { name: names[1], call_id: 'call_0__cindy_dup_2' },
      { call_id: 'call_0__cindy_dup_2', output: 'saved' },
    ]);
    expect(normalizedAfter).toEqual(prepareResponsesCompatibility(normalizedBefore, policy).body);
  });

  it('leaves prior undeclared calls alone when tools are provided inside the input', () => {
    const declaration = { type: 'additional_tools', tools: [{ type: 'function', name: 'read' }] };
    const request = { input: [declaration, ...input] };
    expect(prepareResponsesCompatibility(request, { customTools: 'functions' }).body).toEqual(request);
  });

  it('only converts undeclared custom tool history for routes whose provider does not accept custom tools', () => {
    const request = { tool_choice: 'none', input };
    const adapter = createCodexResponsesCompatibilityAdapter();
    const relay = { harness: 'codex' as const, protocol: 'openai-responses' as const,
      upstreamBase: 'https://relay.example/v1', model: 'amazon/nova-pro-v1' };
    expect(adapter.adaptRequest(request, 1, relay, false, { customTools: 'functions' })).toBeNull();
    adapter.releaseResponse(1);
    const xai = { ...relay, upstreamBase: 'https://api.x.ai/v1', model: 'grok-4.6' };
    const converted = adapter.adaptRequest(request, 2, xai, false, { customTools: 'functions' }) as {
      input: Array<Record<string, unknown>>;
    };
    expect(converted.input[0]).toMatchObject({ type: 'function_call', name: 'exec', call_id: 'one' });
    expect(converted.input[1]).toMatchObject({ type: 'function_call', name: 'apply_patch', call_id: 'two' });
    adapter.releaseResponse(2);
  });

  it('still uses the declared tool schema and response mapping on tool-enabled turns', () => {
    const adapter = createCodexResponsesCompatibilityAdapter();
    const tools = [{ type: 'custom', name: 'exec', description: 'Run a command' }];
    const request = { tools, input: [input[0], input[3]] };
    const result = adapter.adaptRequest(request, 2, undefined, false, { customTools: 'functions' }) ?? request;
    expect(result).toMatchObject({
      tools: [{ type: 'function', name: 'exec', parameters: { type: 'object' } }],
      input: [{ type: 'function_call', call_id: 'one' }, { type: 'function_call_output', call_id: 'one' }],
    });
    expect(adapter.createResponseTransform(2, { contentType: 'application/json', contentEncoding: '' })).not.toBeNull();
  });
});
