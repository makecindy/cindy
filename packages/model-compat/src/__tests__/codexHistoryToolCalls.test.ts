import { describe, expect, it } from 'vitest';
import { createCodexResponsesCompatibilityAdapter, prepareResponsesCompatibility } from '../index';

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
    expect(result).toEqual({ ...request, input: [
      { type: 'function_call', name: 'exec', id: 'fc_1', call_id: 'one', arguments: JSON.stringify({ input: 'text("你好")' }) },
      { type: 'function_call', name: 'apply_patch', id: 'fc_2', call_id: 'two', arguments: '{"input":"patch"}' },
      { type: 'function_call_output', id: 'fco_2', call_id: 'two', output: 'saved' },
      { type: 'function_call_output', id: 'fco_1', call_id: 'one', output: 'ok' },
      input[4],
    ] });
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

  it('leaves prior undeclared calls alone when tools are provided inside the input', () => {
    const declaration = { type: 'additional_tools', tools: [{ type: 'function', name: 'read' }] };
    const request = { input: [declaration, ...input] };
    expect(prepareResponsesCompatibility(request, { customTools: 'functions' }).body).toEqual(request);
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
