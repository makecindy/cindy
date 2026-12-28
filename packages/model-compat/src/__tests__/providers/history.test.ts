import { describe, expect, it } from 'vitest';
import {
  normalizeRepeatedResponseToolCallIds,
  normalizeRepeatedResponseToolCallIdsFromBody,
  normalizeDeepSeekV41ToolHistory,
  normalizeKimiToolHistory,
  normalizeStrictGatewayHistory,
} from '../../providers/history';
import { normalizeByteDanceSeedInput, stripEmptyResponseMessage } from '../../providers/seed';
import type { CompatibilityRoute } from '../../profiles';

describe('Kimi route-scoped tool history', () => {
  const route: CompatibilityRoute = { harness: 'codex', protocol: 'openai-chat', upstreamBase: 'https://api.kimi.com/coding/v1', model: 'k3', authMode: 'oauth' };
  const call = { type: 'function_call', call_id: 'exec:83', name: 'read', arguments: '{}' };
  const assistant = { type: 'message', role: 'assistant', content: 'Checking.' };
  const output = { type: 'function_call_output', call_id: 'exec:83', output: 'value' };
  it('preserves parallel batches, reasoning, media and wire model without mutating input', () => {
    const reasoning = { type: 'reasoning', summary: [{ type: 'summary_text', text: 'synthetic' }] };
    const patch = { type: 'custom_tool_call', call_id: 'patch:1', name: 'apply_patch', input: 'patch' };
    const media = { type: 'custom_tool_call_output', call_id: 'patch:1', output: [{ type: 'input_image', image_url: 'data:image/png;base64,AA==' }] };
    const second = { ...call, call_id: 'exec:84' };
    const secondOutput = { ...output, call_id: 'exec:84' };
    const input = [reasoning, call, patch, media, assistant, output, second, assistant, secondOutput];
    const body = { model: 'k3[1m]', input, reasoning: { effort: 'high' } };
    const snapshot = structuredClone(body);
    const normalized = normalizeKimiToolHistory(body, { ...route, model: body.model, authMode: 'api-key' });
    expect(normalized).toEqual({ ...body, input: [reasoning, call, patch, media, output, assistant, second, secondOutput, assistant] });
    expect(body).toEqual(snapshot);
    expect(normalizeKimiToolHistory(normalized!, route)).toBeNull();
    expect(normalizeStrictGatewayHistory(body)).toBeNull();
  });

  it.each([
    { upstreamBase: 'https://api.openai.com/v1' },
    { upstreamBase: 'https://api.kimi.com.evil.example/coding/v1' },
    { upstreamBase: 'https://api.kimi.com/coding/v10' },
    { upstreamBase: 'http://api.kimi.com/coding/v1' },
    { model: 'other' },
    { protocol: 'openai-responses' as const },
    { harness: 'pi' as const },
  ])('does not infer Kimi policy from a bare name or lookalike route: %j', override => {
    expect(normalizeKimiToolHistory({ model: 'k3', input: [call, assistant, output] }, { ...route, ...override })).toBeNull();
  });

  it.each([
    [call, output, assistant],
    [call, assistant],
    [call, assistant, { type: 'message', role: 'user', content: 'interrupt' }, output],
    [call, assistant, { type: 'reasoning', summary: [] }, output],
    [call, assistant, { type: 'message', role: 'developer', content: 'context' }, output],
    [call, assistant, { ...output, type: 'custom_tool_call_output' }],
    [call, assistant, { type: 'function_call_output', call_id: call.call_id }],
    [call, assistant, output, { ...output }],
    [call, { ...call }, assistant, output],
    [call, assistant, { ...output, call_id: 'unrelated' }],
  ])('leaves normal, incomplete, ambiguous and cross-boundary histories intact', (...input) => {
    const body = { model: 'k3', input };
    const snapshot = structuredClone(body);
    expect(normalizeKimiToolHistory(body, route)).toBeNull();
    expect(body).toEqual(snapshot);
  });
});

describe('Responses tool history normalization', () => {
  it('rewrites repeated calls together with their ordered outputs', () => {
    const body = {
      model: 'amazon/nova-pro-v1',
      input: [
        { type: 'function_call', call_id: 'call_retry', name: 'write', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_retry', output: 'failed' },
        { type: 'function_call', call_id: 'call_retry', name: 'write', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_retry', output: 'succeeded' },
      ],
    };

    const normalized = normalizeRepeatedResponseToolCallIds(body);

    expect(normalized?.input).toEqual([
      { type: 'function_call', call_id: 'call_retry', name: 'write', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_retry', output: 'failed' },
      { type: 'function_call', call_id: 'call_retry__cindy_dup_2', name: 'write', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_retry__cindy_dup_2', output: 'succeeded' },
    ]);
    expect(body.input[2]?.call_id).toBe('call_retry');
  });

  it('combines excess results for a single call and leaves valid history untouched', () => {
    const duplicateOutput = {
      input: [
        { type: 'function_call', call_id: 'call_once', name: 'read', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_once', output: 'first' },
        { type: 'function_call_output', call_id: 'call_once', output: 'duplicate' },
      ],
    };
    expect(normalizeRepeatedResponseToolCallIds(duplicateOutput)?.input).toEqual(
      [duplicateOutput.input[0], { ...duplicateOutput.input[1], output: 'first\n\nduplicate' }],
    );

    const valid = {
      input: [
        { type: 'function_call', call_id: 'call_unique', name: 'read', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_unique', output: 'ok' },
      ],
    };
    expect(normalizeRepeatedResponseToolCallIds(valid)).toBeNull();
  });

  it.each([false, true])('preserves progress and final media output in wire order (progress first: %s)', progressFirst => {
    const call = { type: 'custom_tool_call', call_id: 'call_exec', name: 'exec', input: 'script' };
    const progress = { type: 'custom_tool_call_output', call_id: call.call_id, output: 'Still working' };
    const final = { ...progress, output: [{ type: 'input_image', image_url: 'https://example.test/result.png' }] };
    const otherCall = { ...call, call_id: 'call_other' };
    const otherResult = { ...progress, call_id: otherCall.call_id, output: 'Other result' };
    const outputs = progressFirst ? [progress, final] : [final, progress];
    const body = { input: [call, otherCall, outputs[0], otherResult, outputs[1]] };
    const snapshot = structuredClone(body);
    const normalized = normalizeRepeatedResponseToolCallIds(body);
    expect(normalized?.input).toEqual([
      call, otherCall,
      { ...outputs[0], output: progressFirst
        ? [{ type: 'input_text', text: progress.output }, ...final.output]
        : [...final.output, { type: 'input_text', text: progress.output }] },
      otherResult,
    ]);
    expect(body).toEqual(snapshot);
    expect(normalizeRepeatedResponseToolCallIds(normalized!)).toBeNull();
  });

  it('does not discard malformed or pre-call output when merging would be unsafe', () => {
    const call = { type: 'custom_tool_call', call_id: 'call_exec', name: 'exec', input: 'script' };
    const output = { type: 'custom_tool_call_output', call_id: call.call_id, output: 'result' };
    for (const input of [
      [output, call, output],
      [call, output, { ...output, type: 'function_call_output' }],
      [call, output, { ...output, output: { unknown: 'result' } }],
    ]) {
      const body = { input };
      const snapshot = structuredClone(body);
      expect(normalizeRepeatedResponseToolCallIds(body)).toBeNull();
      expect(body).toEqual(snapshot);
    }
  });

  it('avoids colliding with an existing call ID when creating a duplicate suffix', () => {
    const body = {
      input: [
        { type: 'function_call', call_id: 'call_retry', name: 'write', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_retry', output: 'first' },
        { type: 'function_call', call_id: 'call_retry', name: 'write', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_retry', output: 'second' },
        { type: 'function_call', call_id: 'call_retry__cindy_dup_2', name: 'read', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_retry__cindy_dup_2', output: 'independent' },
      ],
    };

    const normalized = normalizeRepeatedResponseToolCallIds(body);

    expect(normalized?.input).toEqual([
      body.input[0], body.input[1],
      { ...body.input[2], call_id: 'call_retry__cindy_dup_3' },
      { ...body.input[3], call_id: 'call_retry__cindy_dup_3' },
      body.input[4], body.input[5],
    ]);
  });

  it('keeps custom tool calls paired with their custom outputs', () => {
    const body = {
      input: [
        { type: 'custom_tool_call', call_id: 'call_custom', name: 'apply_patch', input: 'one' },
        { type: 'custom_tool_call_output', call_id: 'call_custom', output: 'first' },
        { type: 'custom_tool_call', call_id: 'call_custom', name: 'apply_patch', input: 'two' },
        { type: 'custom_tool_call_output', call_id: 'call_custom', output: 'second' },
      ],
    };

    const normalized = normalizeRepeatedResponseToolCallIds(body);

    expect(normalized?.input).toEqual([
      body.input[0], body.input[1],
      { ...body.input[2], call_id: 'call_custom__cindy_dup_2' },
      { ...body.input[3], call_id: 'call_custom__cindy_dup_2' },
    ]);
  });

  it('declines same-kind custom repairs when a result is missing or the calls overlap', () => {
    const call = (name: string) => ({ type: 'custom_tool_call', call_id: 'shared', name, input: 'example' });
    const result = (output: string) => ({ type: 'custom_tool_call_output', call_id: 'shared', output });
    const [format, render] = [call('format'), call('render')];
    const [formatted, rendered] = [result('format-result'), result('render-result')];
    for (const input of [
      [format, render, rendered], [format, render, rendered, formatted], [format, render, formatted, rendered],
    ]) {
      expect(normalizeRepeatedResponseToolCallIds({ input })).toBeNull();
    }
  });

  it.each([false, true])('declines a cross-kind repair without relabeling either receipt (custom first: %s)', customFirst => {
    const fn = { type: 'function_call', call_id: 'reused', name: 'lookup', arguments: '{}' };
    const custom = { type: 'custom_tool_call', call_id: 'reused', name: 'format', input: 'example' };
    const fnResult = { type: 'function_call_output', call_id: 'reused', output: 'lookup-result' };
    const customResult = { type: 'custom_tool_call_output', call_id: 'reused', output: 'format-result' };
    const calls = customFirst ? [custom, fn] : [fn, custom];
    const results = customFirst ? [customResult, fnResult] : [fnResult, customResult];
    const wrong = Buffer.from(JSON.stringify({ input: [...calls, results[1], results[0]] }));
    const snapshot = Buffer.from(wrong);
    expect(normalizeRepeatedResponseToolCallIdsFromBody(wrong)).toBeNull();
    expect(wrong).toEqual(snapshot);

    const valid = normalizeRepeatedResponseToolCallIdsFromBody(Buffer.from(JSON.stringify({ input: [...calls, ...results] })));
    expect(valid && JSON.parse(valid.toString('utf8')).input).toEqual([
      calls[0], { ...calls[1], call_id: 'reused__cindy_dup_2' },
      results[0], { ...results[1], call_id: 'reused__cindy_dup_2' },
    ]);
  });

  it('keeps ambiguous mixed histories untouched rather than dropping or guessing a receipt', () => {
    const f = { type: 'function_call', call_id: 'shared', name: 'read', arguments: '{}' };
    const c = { type: 'custom_tool_call', call_id: 'shared', name: 'format', input: 'example' };
    const fo = { type: 'function_call_output', call_id: 'shared', output: 'read-result' };
    const co = { type: 'custom_tool_call_output', call_id: 'shared', output: 'format-result' };
    for (const input of [
      [f, fo, c, co, { ...fo, output: 'extra' }], [co, f, fo, c, co], [f, fo, c],
      [f, { ...f, name: 'second' }, c, fo, { ...fo, output: 'second' }, co],
      [f, fo, f, fo, co], [fo, co],
      [fo, co, ...[f, fo, f, fo].map(item => ({ ...item, call_id: 'other' }))],
    ]) {
      const raw = Buffer.from(JSON.stringify({ input }));
      const snapshot = Buffer.from(raw);
      expect(normalizeRepeatedResponseToolCallIdsFromBody(raw)).toBeNull();
      expect(raw).toEqual(snapshot);
    }

    const serial = { input: [f, fo, f, { ...fo, output: 'second' }, c, co] };
    const repaired = normalizeRepeatedResponseToolCallIds(serial);
    expect(repaired?.input).toEqual([
      f, fo, { ...f, call_id: 'shared__cindy_dup_2' }, { ...fo, output: 'second', call_id: 'shared__cindy_dup_2' },
      { ...c, call_id: 'shared__cindy_dup_3' }, { ...co, call_id: 'shared__cindy_dup_3' },
    ]);
  });

  it('provides a byte-body repair for the exact 400 recovery path', () => {
    const repaired = normalizeRepeatedResponseToolCallIdsFromBody(Buffer.from(JSON.stringify({
      input: [
        { type: 'function_call', call_id: 'call_1', name: 'run', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'one' },
        { type: 'function_call_output', call_id: 'call_1', output: 'duplicate' },
      ],
    })));

    expect(repaired && JSON.parse(repaired.toString('utf8')).input).toHaveLength(2);
    expect(normalizeRepeatedResponseToolCallIdsFromBody(Buffer.from('{'))).toBeNull();
  });
});

describe('DeepSeek V4.1 interleaved tool results', () => {
  const call = { type: 'function_call', call_id: 'call_1', name: 'read', arguments: '{}' };
  const output = { type: 'function_call_output', call_id: 'call_1', output: 'one' };
  const developer = { type: 'message', role: 'developer', content: 'Keep the result.' };

  it('preserves reasoning, multiple results and image output while completing the batch', () => {
    const reasoning = { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'synthetic' }] };
    const patch = { type: 'custom_tool_call', call_id: 'call_2', name: 'apply_patch', input: 'patch' };
    const image = { type: 'custom_tool_call_output', call_id: 'call_2', output: [{ type: 'input_image', image_url: 'data:image/png;base64,AA==' }] };
    const extraDeveloper = { role: 'developer', content: 'Continue.' };
    const user = { type: 'message', role: 'user', content: 'Next turn.' };
    const input = [reasoning, call, patch, image, developer, output, extraDeveloper, user];
    const body = { model: 'deepseek/deepseek-v4.1-flash', input };

    const result = normalizeDeepSeekV41ToolHistory(body);

    expect(result).toEqual({ kind: 'normalized', body: { ...body, input: [reasoning, call, patch, image, output, developer, extraDeveloper, user] } });
    expect(body.input).toEqual([reasoning, call, patch, image, developer, output, extraDeveloper, user]);
    if (result.kind !== 'normalized') throw new Error('expected normalized history');
    expect(normalizeDeepSeekV41ToolHistory(result.body)).toEqual({ kind: 'unchanged' });
  });

  it.each([
    [call, output, developer],
    [developer, call, output],
    [call, { type: 'message', role: 'user', content: 'interruption' }, output],
    [call, { type: 'reasoning', content: [] }, output],
    [call],
  ])('leaves history without an interleaved developer message unchanged', (...input) => {
    expect(normalizeDeepSeekV41ToolHistory({ input })).toEqual({ kind: 'unchanged' });
  });

  it.each([
    [call, developer],
    [call, developer, { ...output, output: undefined, name: 'other' }],
    [call, developer, { type: 'function_call_output', call_id: 'call_1' }],
    [call, developer, { ...output, type: 'custom_tool_call_output' }],
    [call, developer, { ...output, namespace: 'other' }],
    [call, developer, output, { ...output }],
    [call, { ...call }, developer, output],
    [call, developer, { type: 'message', role: 'user', content: 'interruption' }, output],
    [call, developer, { type: 'reasoning', content: [] }, output],
    [call, developer, { ...output, call_id: 'other' }],
  ])('rejects an incomplete or ambiguous developer-interleaved batch', (...input) => {
    expect(normalizeDeepSeekV41ToolHistory({ input })).toEqual({ kind: 'invalid' });
  });
});

describe('stripEmptyResponseMessage whitespace handling', () => {
  it('drops whitespace-only string and output_text response messages while preserving non-empty siblings', () => {
    expect(stripEmptyResponseMessage({ type: 'message', role: 'assistant', content: '\n  ' })).toBeNull();
    expect(
      stripEmptyResponseMessage({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: '\n' }],
      }),
    ).toBeNull();
    expect(
      stripEmptyResponseMessage({
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'output_text', text: '\n' },
          { type: 'output_text', text: 'kept' },
        ],
      }),
    ).toEqual({
      item: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'kept' }],
      },
      changed: true,
    });
  });

  it('normalizes ByteDance Seed input containing whitespace-only assistant replies', () => {
    const normalized = normalizeByteDanceSeedInput({
      model: 'doubao-seed-2.0',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '\n' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'next' }] },
      ],
    });
    expect(normalized?.input).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'next' }] },
    ]);
  });
});
