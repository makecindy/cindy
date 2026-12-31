import { describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import { chatCompatibilityCapabilities, createCodexResponsesCompatibilityAdapter, normalizeProviderRequest, prepareResponsesCompatibility, resolveProviderCompatibilityProfile, sanitizeXaiTools, hasCacheOnlySearchProhibition } from '../index';
import { createResponsesCustomToolFunctionAdapter } from '../cindy/custom-tool-function-adapter';
import { mapReasoningEffort } from '../upstream/reasoning-effort';

async function responseText(transform: NodeJS.ReadWriteStream, text: string) {
  const output: Buffer[] = [];
  const done = new Promise<string>((resolve, reject) => {
    transform.on('data', chunk => output.push(Buffer.from(chunk)));
    transform.on('error', reject);
    transform.on('end', () => resolve(Buffer.concat(output).toString()));
  });
  Readable.from([...Buffer.from(text)].map(byte => Buffer.from([byte]))).pipe(transform);
  return done;
}

describe('request-owned Responses compatibility', () => {
  it('sends the preview search dialect only to Agnes while preserving callable tools and history', () => {
    const route = { harness: 'codex', protocol: 'openai-responses', model: 'agnes-3.0-flash',
      upstreamBase: 'https://apihub.agnes-ai.com/v1/' } as const;
    const fn = { type: 'function', name: 'web_search' };
    const input = [{ type: 'web_search_call', id: 'ws_1', status: 'completed' }];
    const search = { type: 'web_search', search_context_size: 'low' };
    const preview = { ...search, type: 'web_search_preview' };
    for (const restriction of [{ external_web_access: false }, { filters: { allowed_domains: ['example.org'] } }]) {
      const restricted = { tools: [{ ...search, ...restriction }], tool_choice: { type: 'web_search' } };
      expect(normalizeProviderRequest(restricted, route)).toBe(restricted);
    }
    for (const [choice, expected] of [
      [{ type: 'web_search' }, { type: 'web_search_preview' }],
      [{ type: 'allowed_tools', mode: 'required', tools: [fn, { type: 'web_search' }] },
        { type: 'allowed_tools', mode: 'required', tools: [fn, { type: 'web_search_preview' }] }],
    ]) {
      const body = { tools: [fn, search], input, tool_choice: choice };
      expect(normalizeProviderRequest(body, route)).toEqual({ tools: [fn, preview], input, tool_choice: expected });
      expect(normalizeProviderRequest(body, { ...route, upstreamBase: 'https://api.openai.com/v1' })).toEqual(body);
    }
  });
  it.each(['application/json', 'text/event-stream'])('scopes self-named conflicts to selected namespace tools (%s)', async contentType => {
    for (const kind of ['custom', 'function']) {
      for (const selection of ['bare', 'allowed', 'namespace', 'auto']) {
        const adapter = createCodexResponsesCompatibilityAdapter();
        const tool = { type: kind, name: 'x', parameters: { type: 'object', properties: {} } };
        const selector = { type: kind, name: 'x' };
        const tool_choice = selection === 'auto' ? 'auto' : selection === 'allowed'
          ? { type: 'allowed_tools', tools: [selector] }
          : selection === 'namespace' ? { ...selector, namespace: 'x' } : selector;
        adapter.adaptRequest({ tools: [tool, { type: 'namespace', name: 'x', tools: [tool] }], tool_choice }, 14, undefined, true);
        const output = [{ type: 'function_call', name: 'x', namespace: 'x', call_id: 'selected', arguments: kind === 'custom' ? '{"input":"task"}' : '{}' }];
        const sse = contentType === 'text/event-stream';
        const wire = sse ? `data: ${JSON.stringify({ type: 'response.completed', response: { output } })}\n\n` : JSON.stringify({ output });
        const text = await responseText(adapter.createResponseTransform(14, { contentType, contentEncoding: '' })!, wire);
        const parsed = JSON.parse(sse ? text.trim().slice(6) : text);
        const call = (sse ? parsed.response : parsed).output[0];
        expect(call).toMatchObject(kind === 'custom' ? { type: 'custom_tool_call', name: 'x', input: 'task' } : { type: 'function_call', name: 'x', arguments: '{}' });
        if (selection === 'namespace' || selection === 'auto') expect(call.namespace).toBe('x');
        else expect(call).not.toHaveProperty('namespace');
      }
    }
    const adapter = createCodexResponsesCompatibilityAdapter();
    adapter.adaptRequest({ tools: [{ type: 'custom', name: 'x' }, { type: 'custom', name: 'x', namespace: 'x' }] }, 15, undefined, true);
    const output = [{ type: 'function_call', name: 'x', namespace: 'x', call_id: 'inline', arguments: '{"input":"task"}' }];
    const sse = contentType === 'text/event-stream';
    const wire = sse ? `data: ${JSON.stringify({ type: 'response.completed', response: { output } })}\n\n` : JSON.stringify({ output });
    const text = await responseText(adapter.createResponseTransform(15, { contentType, contentEncoding: '' })!, wire);
    const parsed = JSON.parse(sse ? text.trim().slice(6) : text);
    expect((sse ? parsed.response : parsed).output[0].namespace).toBe('x');
  });

  it.each(['application/json', 'text/event-stream'])('preserves custom conflicts during function scrubbing (%s)', async contentType => {
    for (const conflict of [false, true]) {
      const adapter = createCodexResponsesCompatibilityAdapter();
      adapter.adaptRequest({ tools: [
        { type: 'namespace', name: 'x', tools: [{ type: 'custom', name: 'y' }] },
        ...(conflict ? [{ type: 'namespace', name: 'x__y', tools: [{ type: 'custom', name: 'x__y' }] }] : []),
      ] }, 13, undefined, true);
      const output = [{ type: 'function_call', name: 'x__y', namespace: 'x__y', call_id: 'custom', arguments: '{"input":"task"}' }];
      const sse = contentType === 'text/event-stream';
      const wire = sse ? `data: ${JSON.stringify({ type: 'response.completed', response: { output } })}\n\n` : JSON.stringify({ output });
      const text = await responseText(adapter.createResponseTransform(13, { contentType, contentEncoding: '' })!, wire);
      const parsed = JSON.parse(sse ? text.trim().slice(6) : text);
      expect((sse ? parsed.response : parsed).output[0]).toMatchObject({
        type: 'custom_tool_call', namespace: conflict ? 'x__y' : 'x',
        name: conflict ? 'x__y' : 'y', call_id: 'custom', input: 'task',
      });
    }
  });

  it.each(['application/json', 'text/event-stream'])('preserves logical conflicts during response repair (%s)', async contentType => {
    const parameters = { type: 'object', properties: {} };
    for (const conflict of [false, true]) {
      const adapter = createCodexResponsesCompatibilityAdapter();
      adapter.adaptRequest({ input: [{ type: 'additional_tools', tools: [
        { type: 'custom', name: 'exec' },
        { type: 'function', name: 'foo', parameters },
        ...(conflict ? [
          { type: 'namespace', name: 'mcp', tools: [{ type: 'custom', name: 'apply_patch' }] },
          { type: 'namespace', name: 'foo', tools: [{ type: 'function', name: 'foo', parameters }] },
        ] : []),
      ] }] }, 12, undefined, true);
      const output = [
        { type: 'function_call', name: 'apply_patch', call_id: 'patch', arguments: '{"input":"patch"}' },
        { type: 'function_call', name: 'foo', namespace: 'foo', call_id: 'foo', arguments: '{}' },
      ];
      const sse = contentType === 'text/event-stream';
      const wire = sse ? `data: ${JSON.stringify({ type: 'response.completed', response: { output } })}\n\n` : JSON.stringify({ output });
      const text = await responseText(adapter.createResponseTransform(12, { contentType, contentEncoding: '' })!, wire);
      const parsed = JSON.parse(sse ? text.trim().slice(6) : text);
      const restored = (sse ? parsed.response : parsed).output;
      if (conflict) expect(restored).toEqual(output);
      else {
        expect(restored[0]).toMatchObject({ type: 'custom_tool_call', name: 'exec' });
        expect(restored[1]).toEqual({ type: 'function_call', name: 'foo', call_id: 'foo', arguments: '{}' });
      }
    }
  });

  it.each(['application/json', 'text/event-stream'])('round-trips colliding collaboration tools (%s)', async contentType => {
    const adapter = createCodexResponsesCompatibilityAdapter();
    const parameters = { type: 'object', properties: { count: { type: 'integer' } } };
    const input = {
      tools: [
        { type: 'function', name: 'collaboration__followup_task', parameters },
        { type: 'namespace', name: 'collaboration', tools: [{ type: 'function', name: 'followup_task', parameters }] },
      ],
      input: [{ type: 'function_call', namespace: 'collaboration', name: 'followup_task', call_id: 'old', arguments: '{"count":1}' }],
      tool_choice: { type: 'function', namespace: 'collaboration', name: 'followup_task' },
    };
    const request = adapter.adaptRequest(input, 1, undefined, true) as {
      tools: Array<{ type: string; name: string }>;
      input: Array<Record<string, unknown>>;
      tool_choice: unknown;
    };
    expect(request.tools).toHaveLength(2);
    expect(request.tools.every(tool => tool.type === 'function')).toBe(true);
    const name = request.tools[1].name;
    expect(name).not.toBe('collaboration__followup_task');
    expect(request.tool_choice).toEqual({ type: 'function', name });
    expect(request.input[0]).toMatchObject({ name, call_id: 'old' });
    expect(request.input[0]).not.toHaveProperty('namespace');
    const output = [{ type: 'function_call', status: 'completed', name, call_id: 'new', arguments: '{"count":2.0}' }];
    const sse = contentType === 'text/event-stream';
    const wire = sse ? `data: ${JSON.stringify({ type: 'response.completed', response: { output } })}\n\n` : JSON.stringify({ output });
    const text = await responseText(adapter.createResponseTransform(1, { contentType, contentEncoding: '' })!, wire);
    const parsed = JSON.parse(sse ? text.trim().slice(6) : text);
    expect((sse ? parsed.response : parsed).output[0]).toMatchObject({
      type: 'function_call', namespace: 'collaboration', name: 'followup_task', call_id: 'new', arguments: '{"count":2}',
    });
  });

  it.each(['function', 'custom'])('keeps original selector kind and colliding %s identity separate', kind => {
    const body = {
      tools: [
        { type: 'function', name: 'collaboration__followup_task', parameters: { type: 'object', properties: {} } },
        { type: 'namespace', name: 'collaboration', tools: [{ type: kind, name: 'followup_task', description: 'Continue task' }] },
      ],
      tool_choice: { type: 'allowed_tools', tools: [{ type: kind, namespace: 'collaboration', name: 'followup_task' }] },
    };
    const prepared = prepareResponsesCompatibility(body, { namespaceTools: 'functions', customTools: 'functions' });
    const request = prepared.body as { tools: Array<{ type: string; name: string }> };
    const name = request.tools[1]!.name;
    const restored = JSON.parse(prepared.restoreJson(JSON.stringify({ output: [
      { type: 'function_call', name, call_id: 'namespace', arguments: '{"input":"task"}' },
      { type: 'function_call', name: 'collaboration__followup_task', call_id: 'bare', arguments: '{}' },
    ] })));
    expect(restored.output[0]).toMatchObject({ type: kind === 'custom' ? 'custom_tool_call' : 'function_call', name: 'followup_task', namespace: 'collaboration' });
    expect(restored.output[1]).toEqual({ type: 'function_call', name: 'collaboration__followup_task', call_id: 'bare', arguments: '{}' });
    if (kind === 'custom') expect(restored.output[0].input).toBe('task');
    const denied = prepareResponsesCompatibility({ ...body, tool_choice: { type: kind === 'custom' ? 'function' : 'custom', namespace: 'collaboration', name: 'followup_task' } }, { namespaceTools: 'functions', customTools: 'functions' });
    expect(JSON.parse(denied.restoreJson(JSON.stringify({ output: [{ type: 'function_call', name, arguments: '{}' }] }))).output[0]).not.toHaveProperty('namespace');
  });

  it('reserves later inline names and keeps duplicate declarations and bare selectors stable', () => {
    const bare = { type: 'function', name: 'collaboration__followup_task' };
    const group = { type: 'namespace', name: 'collaboration', tools: [{ type: 'function', name: 'followup_task' }] };
    for (const tools of [[bare, group], [group, bare]]) {
      const input = [{ type: 'additional_tools', tools: [{ type: 'function', name: 'collaboration__followup_task_2' }, group] }];
      const prepared = prepareResponsesCompatibility({ tools, input, tool_choice: { type: 'function', name: bare.name } }, { namespaceTools: 'functions' });
      const body = prepared.body as { tools: Array<{ name: string }>; input: Array<{ tools: Array<{ name: string }> }>; tool_choice: unknown };
      expect([...body.tools, ...body.input[0]!.tools].map(tool => tool.name).sort()).toEqual([
        bare.name, 'collaboration__followup_task_2', 'collaboration__followup_task_3',
      ]);
      expect(body.tool_choice).toEqual({ type: 'function', name: bare.name });
      const response = { output: [{ type: 'function_call', name: bare.name, arguments: '{}' }] };
      expect(JSON.parse(prepared.restoreJson(JSON.stringify(response)))).toEqual(response);
    }
  });

  it.each(['function', 'custom'])('reserves namespace child logical names for %s selectors', kind => {
    for (const inline of [false, true]) for (const allowed of [false, true]) {
      const bare = { type: 'function', name: 'a__b' };
      const first = { type: 'namespace', name: 'a', tools: [{ type: kind, name: 'b' }] };
      const second = { type: 'namespace', name: 'a', tools: [{ type: kind, name: 'a__b_2' }] };
      const selector = { type: kind, name: 'a__b_2' };
      const prepared = prepareResponsesCompatibility({
        tools: inline ? [bare, first] : [bare, first, second],
        ...(inline ? { input: [{ type: 'additional_tools', tools: [second] }] } : {}),
        tool_choice: allowed ? { type: 'allowed_tools', tools: [selector] } : selector,
      }, { namespaceTools: 'functions', customTools: 'functions' });
      const body = prepared.body as { tools: Array<{ name: string }>; tool_choice: unknown };
      const selected = { type: 'function', name: 'a__a__b_2' };
      expect(body.tool_choice).toEqual(allowed ? { type: 'allowed_tools', tools: [selected] } : selected);
      expect(body.tools[1]!.name).toBe('a__b_3');
      const restored = JSON.parse(prepared.restoreJson(JSON.stringify({ output: [
        { type: 'function_call', name: 'a__a__b_2', arguments: '{"input":"task"}' },
      ] })));
      expect(restored.output[0]).toMatchObject({
        type: kind === 'custom' ? 'custom_tool_call' : 'function_call', namespace: 'a', name: 'a__b_2',
      });
    }
  });

  it('reserves nested function names across inline catalogs and declaration order', () => {
    const bare = { type: 'function', function: { name: 'a__b' } };
    const reserved = { type: 'function', function: { name: 'a__b_2' } };
    const group = { type: 'namespace', name: 'a', tools: [{ type: 'function', name: 'b' }] };
    for (const tools of [[bare, group], [group, bare]]) {
      const prepared = prepareResponsesCompatibility({ tools,
        input: [{ type: 'additional_tools', tools: [reserved] }],
        tool_choice: { type: 'allowed_tools', tools: [
          { type: 'function', name: 'a__b' },
          { type: 'function', namespace: 'a', name: 'b' },
        ] },
      }, { namespaceTools: 'functions' });
      const body = prepared.body as { tools: Array<{ name?: string; function?: { name: string } }>; input: Array<{ tools: unknown[] }>; tool_choice: unknown };
      expect(body.tools.map(tool => tool.name ?? tool.function?.name).sort()).toEqual(['a__b', 'a__b_3']);
      expect(body.input[0]!.tools).toEqual([reserved]);
      expect(body.tool_choice).toEqual({ type: 'allowed_tools', tools: [
        { type: 'function', name: 'a__b' }, { type: 'function', name: 'a__b_3' },
      ] });
      const response = JSON.parse(prepared.restoreJson(JSON.stringify({ output: [
        { type: 'function_call', name: 'a__b', arguments: '{}' },
        { type: 'function_call', name: 'a__b_3', arguments: '{}' },
      ] })));
      expect(response.output[0]).toEqual({ type: 'function_call', name: 'a__b', arguments: '{}' });
      expect(response.output[1]).toMatchObject({ namespace: 'a', name: 'b' });
    }
  });

  it.each(['application/json', 'text/event-stream'])('restores dotted custom aliases without stealing bare names (%s)', async contentType => {
    for (const bareName of ['mcp__run', 'mcp.run']) {
      const adapter = createCodexResponsesCompatibilityAdapter();
      adapter.adaptRequest({ tools: [
        { type: 'function', name: bareName },
        { type: 'namespace', name: 'mcp', tools: [{ type: 'custom', name: 'run' }] },
      ] }, 9, undefined, true);
      const item = { type: 'function_call', name: 'mcp.run', call_id: 'run', arguments: '{"input":"task"}' };
      const output = [item];
      const sse = contentType === 'text/event-stream';
      const wire = sse ? `data: ${JSON.stringify({ type: 'response.completed', response: { output } })}\n\n` : JSON.stringify({ output });
      const text = await responseText(adapter.createResponseTransform(9, { contentType, contentEncoding: '' })!, wire);
      const parsed = JSON.parse(sse ? text.trim().slice(6) : text);
      const restored = (sse ? parsed.response : parsed).output[0];
      if (bareName === 'mcp.run') expect(restored).toEqual(item);
      else {
        expect(restored).toMatchObject({ type: 'custom_tool_call', namespace: 'mcp', name: 'run', call_id: 'run', input: 'task' });
        expect(restored).not.toHaveProperty('arguments');
      }
    }
  });

  it('does not authorize dotted custom aliases excluded by the original selector', () => {
    const prepared = prepareResponsesCompatibility({
      tools: [{ type: 'namespace', name: 'mcp', tools: [{ type: 'custom', name: 'run' }] }],
      tool_choice: { type: 'function', namespace: 'mcp', name: 'run' },
    }, { namespaceTools: 'functions', customTools: 'functions' });
    const response = { output: [
      { type: 'function_call', name: 'mcp.run', arguments: '{"input":"task"}' },
      { type: 'function_call', name: 'mcp__run', namespace: 'mcp', arguments: '{"input":"task"}' },
    ] };
    expect(JSON.parse(prepared.restoreJson(JSON.stringify(response)))).toEqual(response);
  });

  it.each(['application/json', 'text/event-stream'])('restores custom aliases retaining their namespace (%s)', async contentType => {
    for (const name of ['b', 'a__b_2', 'a.b']) {
      const adapter = createCodexResponsesCompatibilityAdapter();
      adapter.adaptRequest({ tools: [
        { type: 'function', name: 'a__b' },
        { type: 'function', name: 'a__a__b_2' },
        { type: 'namespace', name: 'a', tools: [{ type: 'custom', name: 'b' }] },
      ] }, 8, undefined, true);
      const output = [
        { type: 'function_call', name, namespace: 'a', arguments: '{"input":"task"}' },
        { type: 'function_call', name, namespace: 'other', arguments: '{}' },
        { type: 'function_call', name: 'a__a__b_2', arguments: '{}' },
      ];
      const sse = contentType === 'text/event-stream';
      const wire = sse ? `data: ${JSON.stringify({ type: 'response.completed', response: { output } })}\n\n` : JSON.stringify({ output });
      const text = await responseText(adapter.createResponseTransform(8, { contentType, contentEncoding: '' })!, wire);
      const parsed = JSON.parse(sse ? text.trim().slice(6) : text);
      const restored = (sse ? parsed.response : parsed).output;
      expect(restored[0]).toMatchObject({ type: 'custom_tool_call', namespace: 'a', name: 'b', input: 'task' });
      expect(restored[0]).not.toHaveProperty('arguments');
      expect(restored.slice(1)).toEqual(output.slice(1));
    }
  });

  it.each(['wire', 'dotted', 'wire-qualified', 'dotted-qualified', 'original-qualified'])('restores incremental custom events after allocating a colliding wire name (%s)', async spelling => {
    const adapter = createCodexResponsesCompatibilityAdapter();
    const request = adapter.adaptRequest({ tools: [
      { type: 'function', name: 'tasks__continue' },
      { type: 'namespace', name: 'tasks', tools: [{ type: 'custom', name: 'continue' }] },
    ] }, 7, undefined, true) as { tools: Array<{ name: string }> };
    const item = { type: 'function_call', id: 'fc_task', call_id: 'task', name: spelling.startsWith('original') ? 'continue' : spelling.startsWith('dotted') ? 'tasks.continue' : request.tools[1]!.name, ...(spelling.endsWith('qualified') ? { namespace: 'tasks' } : {}), arguments: '' };
    const args = '{"input":"continue task"}';
    const events = [
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: args },
      { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: args },
      { type: 'response.output_item.done', output_index: 0, item: { ...item, status: 'completed', arguments: args } },
    ];
    const wire = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
    const text = await responseText(adapter.createResponseTransform(7, { contentType: 'text/event-stream', contentEncoding: '' })!, wire);
    const restored = text.trim().split('\n\n').map(block => JSON.parse(block.slice(6)));
    expect(restored.find(event => event.type === 'response.output_item.done').item).toMatchObject({
      type: 'custom_tool_call', namespace: 'tasks', name: 'continue', call_id: 'task', input: 'continue task',
    });
    expect(restored.some(event => event.type === 'response.function_call_arguments.delta')).toBe(false);
  });

  it.each(['json', 'sse'])('preserves declared qualified identities beside allocated custom aliases (%s)', format => {
    const prepared = prepareResponsesCompatibility({ tools: [
      { type: 'function', name: 'a__b' },
      { type: 'namespace', name: 'a', tools: [
        { type: 'custom', name: 'b' }, { type: 'function', name: 'a__b_2' },
      ] },
    ] }, { namespaceTools: 'functions', customTools: 'functions' });
    const original = { type: 'function_call', namespace: 'a', name: 'a__b_2', arguments: '{}' };
    const wireName = (prepared.body as { tools: Array<{ name: string }> }).tools[1]!.name;
    const output = [original, { type: 'function_call', name: wireName, arguments: '{"input":"task"}' }];
    const restored = format === 'json'
      ? JSON.parse(prepared.restoreJson(JSON.stringify({ output }))).output
      : JSON.parse(prepared.createStreamRewrite()(`data: ${JSON.stringify({ type: 'response.completed', response: { output } })}`)[0]!.slice(6)).response.output;
    expect(restored[0]).toEqual(original);
    expect(restored[1]).toMatchObject({ type: 'custom_tool_call', namespace: 'a', name: 'b', input: 'task' });
  });

  it('preserves the original apply_patch policy after namespace lowering', () => {
    const tools = [
      { type: 'function', name: 'editor__apply_patch' },
      { type: 'namespace', name: 'editor', tools: [{ type: 'custom', name: 'apply_patch' }] },
    ];
    for (const customTools of ['preserve-apply-patch', 'functions'] as const) {
      const prepared = prepareResponsesCompatibility({ tools }, { namespaceTools: 'functions', customTools });
      const body = prepared.body as { tools: Array<{ type: string; name: string }> };
      expect(body.tools[1]!.type).toBe(customTools === 'functions' ? 'function' : 'custom');
      expect(body.tools[1]!.name).not.toBe(tools[0]!.name);
    }
  });

  it('repairs native namespace arguments using the original identity, without flattening declarations', () => {
    const body = { tools: [
      { type: 'function', name: 'files__read', parameters: { type: 'object', properties: { value: { type: 'number' } } } },
      { type: 'namespace', name: 'files', tools: [{ type: 'function', name: 'read', parameters: { type: 'object', properties: { value: { type: 'string' } } } }] },
    ] };
    const prepared = prepareResponsesCompatibility(body, { namespaceTools: 'native', repairFunctionArguments: true });
    expect(prepared.body).toBe(body);
    const result = JSON.parse(prepared.restoreJson(JSON.stringify({ status: 'completed', output: [
      { type: 'function_call', name: 'files__read', arguments: '{"value":3}' },
      { type: 'function_call', namespace: 'files', name: 'read', arguments: '{"value":3}' },
    ] })));
    expect(result.output.map((item: { arguments: string }) => item.arguments)).toEqual(['{"value":3}', '{"value":"3"}']);
  });

  it.each(['application/json', 'text/event-stream'])('keeps functions-group tools canonical across catalog order (%s)', async contentType => {
    const bareName = 'collaboration__followup_task';
    const collaboration = { type: 'namespace', name: 'collaboration', tools: [{ type: 'function', name: 'followup_task' }] };
    const functions = { type: 'namespace', name: 'functions', tools: [{ type: 'function', name: bareName }] };
    for (const catalog of [
      { tools: [collaboration, functions], input: [] },
      { tools: [functions, collaboration], input: [] },
      { tools: [collaboration], input: [{ type: 'additional_tools', tools: [functions] }] },
    ]) {
      const adapter = createCodexResponsesCompatibilityAdapter();
      const request = adapter.adaptRequest({ ...catalog,
        input: [...catalog.input, { type: 'function_call', name: bareName, call_id: 'old', arguments: '{}' }],
        tool_choice: { type: 'allowed_tools', tools: [
          { type: 'function', name: bareName },
          { type: 'function', namespace: 'collaboration', name: 'followup_task' },
        ] },
      }, 8, undefined, true) as { tools: Array<{ name: string }>; input: Array<{ type: string; name?: string; tools?: Array<{ name: string }> }>; tool_choice: { tools: Array<{ name: string }> } };
      const names = [...request.tools, ...request.input.flatMap(item => item.tools ?? [])].map(tool => tool.name);
      expect(names).toContain(bareName);
      const namespaceName = names.find(name => name !== bareName)!;
      expect(namespaceName).toBe(`${bareName}_2`);
      expect(request.input.at(-1)!.name).toBe(bareName);
      expect(request.tool_choice.tools.map(tool => tool.name)).toEqual([bareName, namespaceName]);
      const output = [bareName, namespaceName].map(name => ({ type: 'function_call', name, arguments: '{}' }));
      const sse = contentType === 'text/event-stream';
      const wire = sse ? `data: ${JSON.stringify({ type: 'response.completed', response: { output } })}\n\n` : JSON.stringify({ output });
      const text = await responseText(adapter.createResponseTransform(8, { contentType, contentEncoding: '' })!, wire);
      const parsed = JSON.parse(sse ? text.trim().slice(6) : text);
      const restored = (sse ? parsed.response : parsed).output;
      expect(restored[0]).toEqual(output[0]);
      expect(restored[1]).toMatchObject({ name: 'followup_task', namespace: 'collaboration' });
    }
  });

  it.each(['application/json', 'text/event-stream'])('restores namespace and Code Mode identities (%s)', async contentType => {
    const adapter = createCodexResponsesCompatibilityAdapter();
    const input = {
      model: 'xai/grok-4.6',
      tools: [
        { type: 'custom', name: 'exec', description: 'Run JavaScript' },
        { type: 'namespace', name: 'files', tools: [{ type: 'function', name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } }] },
      ],
    };
    const request = adapter.adaptRequest(input, 1, { harness: 'codex', protocol: 'openai-responses', upstreamBase: 'https://cli-chat-proxy.grok.com/v1', model: 'grok-4.6' }, true) as typeof input;
    expect(request.tools.map(tool => tool.name)).toEqual(['exec', 'files__read']);
    const result = { id: 'resp_test', output: [
      { type: 'function_call', id: 'fc_a', call_id: 'a', name: 'exec', arguments: JSON.stringify({ input: 'text("你好")' }) },
      { type: 'function_call', id: 'fc_b', call_id: 'b', name: 'files__read', arguments: '{"path":"README.md"}' },
    ] };
    const sse = contentType === 'text/event-stream';
    const wire = sse ? `data: ${JSON.stringify({ type: 'response.completed', response: result })}\n\n` : JSON.stringify(result);
    const transformed = await responseText(adapter.createResponseTransform(1, { contentType, contentEncoding: '' })!, wire);
    const parsed = JSON.parse(sse ? transformed.trim().slice(6) : transformed);
    const response = sse ? parsed.response : parsed;
    expect(response.output[0]).toMatchObject({ type: 'custom_tool_call', call_id: 'a', name: 'exec', input: 'text("你好")' });
    expect(response.output[1]).toMatchObject({ type: 'function_call', call_id: 'b', namespace: 'files', name: 'read' });
    expect(input.tools[1]!.type).toBe('namespace');
  });

  it.each(['application/json', 'text/event-stream'])('restores malformed Code Mode arguments without failing the response (%s)', async contentType => {
    const logger = { warn: vi.fn() };
    const adapter = createCodexResponsesCompatibilityAdapter({ logger });
    const route = { harness: 'codex', protocol: 'openai-responses', upstreamBase: 'https://gateway.example/v1', model: 'deepseek/deepseek-flash' } as const;
    const request = adapter.adaptRequest({ model: route.model, tools: [
      { type: 'custom', name: 'exec', description: 'Run JavaScript' },
      { type: 'custom', name: 'apply_patch', description: 'Apply a patch' },
    ] }, 3, route, true) as { tools: Array<{ name: string }> };
    const args = '{"input":{"code":"text(1)"}}';
    const item = { type: 'function_call', id: 'fc_a', call_id: 'a', name: request.tools[0]!.name, arguments: args };
    const events = [
      { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: args },
      { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: args },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { output: [item] } },
    ];
    const sse = contentType === 'text/event-stream';
    const wire = sse ? events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') : JSON.stringify({ output: [item] });
    const transformed = await responseText(adapter.createResponseTransform(3, { contentType, contentEncoding: '' })!, wire);
    const restored = { type: 'custom_tool_call', id: 'ctc_a', call_id: 'a', name: 'exec', input: args };
    if (sse) {
      const frames = transformed.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
      expect(frames.find(frame => frame.type === 'response.custom_tool_call_input.done')).toMatchObject({ item_id: 'ctc_a', input: args });
      expect(frames.at(-1).response.output).toEqual([restored]);
    } else {
      expect(JSON.parse(transformed).output).toEqual([restored]);
    }
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]![1]).toMatchObject({ reqId: 3, tool: 'exec', shape: 'non-string-input', fields: ['input:object(1)'] });
  });

  it.each([
    { label: 'no deltas', deltas: [] as string[] },
    { label: 'partial delta', deltas: ['{"input":"te'] },
    { label: 'empty done item', deltas: ['{"input":"text(1)"}'], doneArguments: '' },
    { label: 'empty terminal item', deltas: ['{"input":"text(1)"}'], doneArguments: '', terminalArguments: '' },
    { label: 'no done item', deltas: ['{"input":"text(1)"}'], doneArguments: null, terminalArguments: '' },
    { label: 'empty arguments-done', deltas: ['{"input":"text(1)"}'], argumentCompletion: '', doneArguments: '', terminalArguments: '' },
    { label: 'malformed delta', deltas: ['{"input":{"code":"text(1)"}}'], doneArguments: '', terminalArguments: '', malformed: true },
    { label: 'literal empty object', deltas: ['{"input":"text(1)"}'], doneArguments: '{}', terminalArguments: '', malformed: true, expectedInput: '{}' },
    { label: 'partial arguments-done, complete done item', deltas: [], argumentCompletion: '{"input":"te', terminalArguments: '', earlyInput: '{"input":"te' },
    { label: 'complete arguments-done, corrected done item', deltas: [], argumentCompletion: '{"input":"text(0)"}', terminalArguments: '', earlyInput: 'text(0)' },
    { label: 'partial done item, complete terminal item', deltas: [], doneArguments: '{"input":"te', earlyItemInput: '{"input":"te' },
    { label: 'corrected arguments-done', deltas: [], argumentCompletion: '{"input":"te', laterCompletion: '{"input":"text(1)"}', doneArguments: '', terminalArguments: '', earlyInput: '{"input":"te' },
    { label: 'complete late delta', deltas: ['{"input":"te'], argumentCompletion: '', lateDelta: 'xt(1)"}', doneArguments: '', terminalArguments: '', earlyInput: '{"input":"te' },
    { label: 'late delta after explicit completion', deltas: [], argumentCompletion: '{"input":"text(1)"}', lateDelta: 'ignored', doneArguments: '', terminalArguments: '' },
  ])('keeps Code Mode input across completion events ($label)', async ({ deltas, argumentCompletion, doneArguments, terminalArguments, malformed, expectedInput, earlyInput, earlyItemInput, laterCompletion, lateDelta }) => {
    const logger = { warn: vi.fn() };
    const adapter = createCodexResponsesCompatibilityAdapter({ logger });
    const route = { harness: 'codex', protocol: 'openai-responses', upstreamBase: 'https://gateway.example/v1', model: 'deepseek/deepseek-flash' } as const;
    const request = adapter.adaptRequest({ model: route.model, tools: [
      { type: 'custom', name: 'exec', description: 'Run JavaScript' },
      { type: 'function', name: 'count', parameters: { type: 'object', properties: { count: { type: 'integer' } } } },
    ] }, 4, route, true) as { tools: Array<{ name: string }> };
    const item = { type: 'function_call', id: 'fc_a', call_id: 'a', name: request.tools[0]!.name, arguments: '{"input":"text(1)"}' };
    const ordinary = { type: 'function_call', id: 'fc_b', call_id: 'b', name: 'count', arguments: '{"count":3.0}' };
    const events = [
      { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
      ...deltas.map(delta => ({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta })),
      ...(argumentCompletion === undefined ? [] : [
        { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: argumentCompletion },
      ]),
      ...(lateDelta === undefined ? [] : [{ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: lateDelta }]),
      ...(laterCompletion === undefined ? [] : [
        { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: laterCompletion },
      ]),
      ...(doneArguments === null ? [] : [
        { type: 'response.output_item.done', output_index: 0, item: { ...item, arguments: doneArguments ?? item.arguments } },
      ]),
      { type: 'response.completed', response: { output: [ordinary, { ...item, arguments: terminalArguments ?? item.arguments }] } },
    ];
    const transformed = await responseText(adapter.createResponseTransform(4, { contentType: 'text/event-stream', contentEncoding: '' })!,
      events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
    const frames = transformed.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    const restored = { type: 'custom_tool_call', id: 'ctc_a', call_id: 'a', name: 'exec', input: expectedInput ?? (malformed ? deltas[0] : 'text(1)') };
    if (argumentCompletion !== undefined) {
      expect(frames.filter(frame => frame.type === 'response.custom_tool_call_input.done').map(frame => frame.input))
        .toEqual(laterCompletion === undefined ? [earlyInput ?? restored.input] : [earlyInput, restored.input]);
    }
    if (doneArguments !== null) {
      expect(frames.find(frame => frame.type === 'response.output_item.done').item).toEqual({ ...restored, input: earlyItemInput ?? restored.input });
    }
    expect(frames.at(-1).response.output).toEqual([{ ...ordinary, arguments: '{"count":3}' }, restored]);
    const malformedPreview = (earlyInput ?? earlyItemInput)?.startsWith('{');
    expect(logger.warn).toHaveBeenCalledTimes(malformed || malformedPreview ? 1 : 0);
    if (malformed) expect(logger.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ shape: expectedInput ? 'missing-input' : 'non-string-input' }));
  });

  it.each([
    { label: 'missing names', doneName: undefined, terminalName: undefined },
    { label: 'changed names', doneName: 'provider_alias', terminalName: 'provider_alias' },
    { label: 'active terminal without a name', doneName: null, terminalName: undefined },
  ])('recovers the adapted tool identity across completion events ($label)', async ({ doneName, terminalName }) => {
    const adapter = createCodexResponsesCompatibilityAdapter();
    const request = adapter.adaptRequest({ tools: [
      { type: 'custom', name: 'exec', description: 'Run JavaScript' },
      { type: 'function', name: 'ordinary' },
    ] }, 5) as { tools: Array<{ name: string }> };
    const item = { type: 'function_call', id: 'fc_a', call_id: 'call_a', name: request.tools[0]!.name, arguments: '' };
    const unrelated = { type: 'function_call', id: 'fc_b', call_id: 'call_b', name: 'ordinary', arguments: '{}' };
    const events = [
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: '{"input":"text(1)"}' },
      { type: 'response.output_item.done', output_index: 0, item: unrelated },
      ...(doneName === null ? [] : [{ type: 'response.output_item.done', output_index: 0, item: { ...item, name: doneName } }]),
      { type: 'response.completed', response: { output: [unrelated, { ...item, name: terminalName }] } },
    ];
    const output = await responseText(adapter.createResponseTransform(5, { contentType: 'text/event-stream', contentEncoding: '' })!,
      events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
    const frames = output.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    const restored = { type: 'custom_tool_call', id: 'ctc_a', call_id: 'call_a', name: 'exec', input: 'text(1)' };
    expect(frames.filter(frame => frame.type === 'response.output_item.done').map(frame => frame.item))
      .toEqual(doneName === null ? [unrelated] : [unrelated, restored]);
    expect(frames.at(-1).response.output).toEqual([unrelated, restored]);
  });

  it.each([
    { label: 'output_item.done', itemDone: true, direct: false },
    { label: 'response.completed', itemDone: false, direct: false },
    { label: 'arguments without identity', itemDone: true, direct: true },
  ])('does not match calls without identity ($label)', async ({ itemDone, direct }) => {
    const adapter = direct ? createResponsesCustomToolFunctionAdapter(['exec']) : createCodexResponsesCompatibilityAdapter();
    const request = adapter.adaptRequest({ tools: [
      { type: 'custom', name: 'exec', description: 'Run JavaScript' },
      { type: 'function', name: 'ordinary' },
    ] }, 5) as { tools: Array<{ name: string }> };
    const item = { type: 'function_call', name: request.tools[0]!.name, arguments: '' };
    const unrelated = { type: 'function_call', name: 'ordinary', arguments: '{}' };
    const events = [
      { type: 'response.output_item.added', output_index: 0, item },
      ...(itemDone ? [{ type: 'response.output_item.done', output_index: 0, item: unrelated }] : []),
      ...(direct ? [{ type: 'response.function_call_arguments.done', output_index: 0, arguments: '{"input":"text(1)"}' }] : []),
      { type: 'response.completed', response: { output: [unrelated, { ...item, arguments: '{"input":"text(2)"}' }] } },
    ];
    const output = await responseText(adapter.createResponseTransform(5, { contentType: 'text/event-stream', contentEncoding: '' })!,
      events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
    const frames = output.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    if (itemDone) {
      expect(frames.find(frame => frame.type === 'response.output_item.done').item).toEqual(unrelated);
    }
    if (direct) {
      expect(frames.some(frame => frame.type === 'response.custom_tool_call_input.done')).toBe(false);
    }
    expect(frames.at(-1).response.output).toEqual([unrelated, { type: 'custom_tool_call', name: 'exec', input: 'text(2)' }]);
  });

  it.each([
    { label: 'active at terminal', itemDone: false },
    { label: 'completed at terminal', itemDone: true },
  ])('uses only inline input when anonymous Code Mode calls share a tool name ($label)', async ({ itemDone }) => {
    const adapter = createCodexResponsesCompatibilityAdapter();
    const request = adapter.adaptRequest({ tools: [
      { type: 'custom', name: 'exec', description: 'Run JavaScript' },
      { type: 'function', name: 'ordinary' },
    ] }, 6) as { tools: Array<{ name: string }> };
    const item = { type: 'function_call', name: request.tools[0]!.name, arguments: '' };
    const explicit = { ...item, arguments: '{"input":"text(2)"}' };
    const events = [
      { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '{"input":"text(1)"}' } },
      { type: 'response.output_item.added', output_index: 1, item: explicit },
      { type: 'response.output_item.done', output_index: 1, item: explicit },
      ...(itemDone ? [{ type: 'response.output_item.done', output_index: 0, item }] : []),
      { type: 'response.completed', response: { output: [explicit, item] } },
    ];
    const output = await responseText(adapter.createResponseTransform(6, { contentType: 'text/event-stream', contentEncoding: '' })!,
      events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
    const frames = output.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    const restored = { type: 'custom_tool_call', name: 'exec', input: '' };
    const explicitRestored = { ...restored, input: 'text(2)' };
    expect(frames.filter(frame => frame.type === 'response.output_item.done').map(frame => frame.item))
      .toEqual(itemDone ? [explicitRestored, restored] : [explicitRestored]);
    expect(frames.at(-1).response.output).toEqual([explicitRestored, restored]);
  });

  it.each([
    { label: 'LF then CRLF', delimiter: '\n\r\n' },
    { label: 'CRLF then LF', delimiter: '\r\n\n' },
  ])('restores streamed custom tools across mixed SSE line endings ($label)', async ({ delimiter }) => {
    const adapter = createCodexResponsesCompatibilityAdapter();
    const request = adapter.adaptRequest({ tools: [{ type: 'custom', name: 'exec' }] }, 7) as { tools: Array<{ name: string }> };
    const item = { type: 'function_call', name: request.tools[0]!.name, id: 'fc_a', call_id: 'call_a', arguments: '' };
    const events = [
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: '{"input":"text(1)"}' },
      { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: '' },
    ];
    const transform = adapter.createResponseTransform(7, { contentType: 'text/event-stream', contentEncoding: '' })!;
    const output = await responseText(transform, events.map(event => `data: ${JSON.stringify(event)}${delimiter}`).join(''));
    expect(output.endsWith(delimiter)).toBe(true);
    const frames = output.slice(0, -delimiter.length).split(delimiter);
    expect(frames.map(frame => JSON.parse(frame.slice('data: '.length)))).toMatchObject([
      { type: 'response.output_item.added', item: { type: 'custom_tool_call', id: 'ctc_a', name: 'exec' } },
      { type: 'response.function_call_arguments.delta', item_id: 'ctc_a', delta: '{"input":"text(1)"}' },
      { type: 'response.custom_tool_call_input.delta', item_id: 'ctc_a', delta: 'text(1)' },
      { type: 'response.custom_tool_call_input.done', item_id: 'ctc_a', input: 'text(1)' },
    ]);
  });

  it.each([
    { label: 'matching ids', itemId: 'fc_a', argumentId: 'fc_a', matches: true },
    { label: 'missing id on arguments', itemId: 'fc_a', argumentId: undefined, matches: true },
    { label: 'missing id on item', itemId: undefined, argumentId: 'fc_a', matches: true },
    { label: 'both ids missing', itemId: undefined, argumentId: undefined, matches: true },
    { label: 'conflicting ids', itemId: 'fc_a', argumentId: 'fc_other', matches: false },
  ])('routes streamed Code Mode arguments without crossing item identities ($label)', async ({ itemId, argumentId, matches }) => {
    const adapter = createResponsesCustomToolFunctionAdapter(['exec']);
    const request = adapter.adaptRequest({ tools: [{ type: 'custom', name: 'exec' }] }, 7) as { tools: Array<{ name: string }> };
    const item = { type: 'function_call', name: request.tools[0]!.name, id: itemId, call_id: 'call_a', arguments: '' };
    const events = [
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.function_call_arguments.delta', output_index: 0, item_id: itemId, delta: '{"input":"text(' },
      { type: 'response.function_call_arguments.delta', output_index: 0, item_id: argumentId, delta: '1)"}' },
      { type: 'response.function_call_arguments.done', output_index: 0, item_id: argumentId, arguments: '' },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { output: [item] } },
    ];
    const output = await responseText(adapter.createResponseTransform(7, { contentType: 'text/event-stream', contentEncoding: '' })!,
      events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
    const frames = output.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    const input = matches ? 'text(1)' : '{"input":"text(';
    if (matches) {
      const restoredEvent = frames.find(frame => frame.type === 'response.custom_tool_call_input.done');
      expect(restoredEvent?.input).toBe(input);
      expect(restoredEvent?.item_id).toBe(itemId || argumentId ? 'ctc_a' : undefined);
      expect(frames.filter(frame => frame.type === 'response.function_call_arguments.delta')).toHaveLength(2);
      expect(frames.some(frame => frame.type === 'response.function_call_arguments.done')).toBe(false);
    } else {
      expect(frames).toContainEqual(events[2]);
      expect(frames).toContainEqual(events[3]);
    }
    const restored = { type: 'custom_tool_call', name: 'exec', ...(itemId ? { id: 'ctc_a' } : {}), call_id: 'call_a', input };
    expect(frames.find(frame => frame.type === 'response.output_item.done').item).toEqual(restored);
    expect(frames.at(-1).response.output).toEqual([restored]);
  });

  it.each(['nameless', 'anonymous'])('releases %s completed calls before accepting more active calls', async (kind) => {
    const adapter = createCodexResponsesCompatibilityAdapter();
    const request = adapter.adaptRequest({ tools: [{ type: 'custom', name: 'exec', description: 'Run JavaScript' }] }, 6) as { tools: Array<{ name: string }> };
    const events = Array.from({ length: 257 }, (_, outputIndex) => {
      const item = {
        type: 'function_call',
        ...(kind === 'nameless' ? { call_id: String(outputIndex) } : { name: request.tools[0]!.name }),
        arguments: '',
      };
      return [
        { type: 'response.output_item.added', output_index: outputIndex, item: { ...item, name: request.tools[0]!.name } },
        { type: 'response.output_item.done', output_index: outputIndex, item },
      ];
    }).flat();
    const output = await responseText(adapter.createResponseTransform(6, { contentType: 'text/event-stream', contentEncoding: '' })!,
      events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
    const frames = output.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    expect(frames.filter(frame => frame.type === 'response.output_item.done').map(frame => frame.item.type))
      .toEqual(Array(257).fill('custom_tool_call'));
  });

  it('keeps native GPT namespaces and no-op response bodies unchanged', () => {
    const input = { model: 'gpt-5.4', tools: [{ type: 'namespace', name: 'files', tools: [{ type: 'function', name: 'read' }] }] };
    const adapter = createCodexResponsesCompatibilityAdapter();
    expect(adapter.adaptRequest(input, 1)).toBeNull();
    adapter.releaseResponse(1);
    expect(adapter.createResponseTransform(1, { contentType: 'application/json', contentEncoding: '' })).toBeNull();
  });

  it('restores tool discovery independently from web search', () => {
    const prepared = prepareResponsesCompatibility({ tools: [{ type: 'tool_search' }] }, { toolSearch: 'function' });
    const body = prepared.body as { tools: Array<{ name: string }> };
    const output = JSON.parse(prepared.restoreJson(JSON.stringify({ output: [{ type: 'function_call', name: body.tools[0]!.name, call_id: 'a', arguments: '{"query":"read files"}' }] })));
    expect(output.output[0].type).toBe('tool_search_call');
  });
});

describe('provider policy boundaries across harnesses', () => {
  it.each(['api', 'token-plan-cn', 'token-plan-ams', 'token-plan-sgp'])('normalizes MiMo V2.6 Chat switches on %s', host => {
    for (const model of ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed']) {
      const route = { harness: 'pi' as const, protocol: 'openai-chat' as const,
        upstreamBase: `https://${host}.xiaomimimo.com/v1`, model };
      for (const effort of ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
        expect(normalizeProviderRequest({ model, reasoning_effort: effort }, route)).toEqual({
          model, thinking: { type: effort === 'none' || effort === 'off' ? 'disabled' : 'enabled' },
        });
      }
      const native = { model, reasoning: { effort: 'high' } };
      expect(normalizeProviderRequest(native, { ...route, protocol: 'openai-responses' })).toEqual(native);
      const explicit = { model, thinking: { type: 'disabled' } };
      expect(normalizeProviderRequest(explicit, route)).toEqual(explicit);
      const absent = { model, messages: [] };
      expect(normalizeProviderRequest(absent, route)).toEqual(absent);
      const unknown = { model, reasoning_effort: 'medium' };
      expect(normalizeProviderRequest(unknown, { ...route, upstreamBase: 'https://api.xiaomimimo.com.evil.test/v1' })).toEqual(unknown);
      expect(normalizeProviderRequest(unknown, { ...route, model: 'mimo-v2.7-pro' })).not.toHaveProperty('thinking');
    }
  });
  it.each(['codex', 'claude-code', 'pi'] as const)('only normalizes an actual xAI Responses endpoint for %s', harness => {
    const body = { tools: [{ type: 'web_search', external_web_access: true, user_location: { country: 'CN' } }] };
    const route = { harness, protocol: 'openai-responses' as const, upstreamBase: 'https://api.x.ai/v1', model: 'grok-4.6' };
    expect(normalizeProviderRequest(body, route)).toEqual({ tools: [{ type: 'web_search', user_location: { country: 'CN' } }] });
    expect(normalizeProviderRequest(body, { ...route, upstreamBase: 'https://api.x.ai.evil.test/v1' })).toBe(body);
    expect(normalizeProviderRequest(body, { ...route, protocol: 'openai-chat' })).toBe(body);
  });
  it.each([false, null, 'false'])('does not widen an explicit non-live search declaration (%s)', external_web_access => {
    const body = { tools: [{ type: 'function', name: 'read' }], input: [{ type: 'additional_tools', tools: [{ type: 'web_search_preview', external_web_access }] }], tool_choice: { type: 'web_search_preview' } };
    expect(hasCacheOnlySearchProhibition(body)).toBe(true);
    expect(sanitizeXaiTools(body)).toMatchObject({ tools: [{ type: 'function', name: 'read' }], tool_choice: 'none', input: [] });
  });
  it('strips subscription-only schema markers without touching literals or the public xAI API', () => {
    const parameters = { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: { encrypted: { type: 'string', default: 'encrypted' } }, additionalProperties: false };
    const body = { tools: [{ type: 'function', name: 'read', parameters }] };
    const route = { harness: 'claude-code' as const, protocol: 'openai-responses' as const, model: 'grok-4.6', upstreamBase: 'https://cli-chat-proxy.grok.com/v1' };
    const output = normalizeProviderRequest(body, route) as typeof body;
    expect(output.tools[0]!.parameters).not.toHaveProperty('$schema');
    expect(output.tools[0]!.parameters.properties.encrypted.default).toBe('encrypted');
    expect(normalizeProviderRequest(body, { ...route, upstreamBase: 'https://api.x.ai/v1' })).toBe(body);
  });
  it('does not inherit compatibility by a familiar model name on an unknown gateway', () => {
    expect(resolveProviderCompatibilityProfile({ harness: 'codex', protocol: 'openai-responses', model: 'deepseek-v4-pro', upstreamBase: 'https://gateway.example/v1' })).toBeNull();
  });
});

describe('official OpenCode Go inference endpoint', () => {
  it('promotes added tools for the Go endpoint while leaving Zen alone', () => {
    const route = {
      harness: 'codex' as const, protocol: 'openai-responses' as const, model: 'subq-savant-1.4-free',
    };
    const body = {
      input: [{ type: 'additional_tools', tools: [{ type: 'function', name: 'read' }] }],
    };
    const go = 'https://opencode.ai/inference/go/openai/v1';
    expect(resolveProviderCompatibilityProfile({ ...route, upstreamBase: go })?.id).toBe('opencode-go');
    expect(normalizeProviderRequest(body, { ...route, upstreamBase: go })).toMatchObject({
      input: [], tools: [{ type: 'function', name: 'read' }],
    });
    const zen = 'https://opencode.ai/inference/openai/v1';
    expect(normalizeProviderRequest(body, { ...route, upstreamBase: zen })).toEqual(body);
  });
});

describe('persistent reasoning effort compatibility', () => {
  it('preserves persistent on native OpenAI Codex Responses targets while downgrading unsupported providers and protocols', () => {
    const req = { model: 'gpt-6.3-astra', reasoning: { effort: 'persistent' } };
    expect(normalizeProviderRequest(req, {
      harness: 'codex',
      protocol: 'openai-responses',
      upstreamBase: 'https://chatgpt.com/backend-api/codex',
      model: 'gpt-6.3-astra',
    })).toEqual(req);
    expect(normalizeProviderRequest(req, {
      harness: 'codex',
      protocol: 'openai-responses',
      upstreamBase: 'https://api.openai.com/v1',
      model: 'gpt-6.3-astra',
    })).toEqual(req);

    expect(normalizeProviderRequest({ model: 'gpt-6.3-astra', reasoning_effort: 'persistent' }, {
      harness: 'codex',
      protocol: 'openai-chat',
      upstreamBase: 'https://api.openai.com/v1',
      model: 'gpt-6.3-astra',
    })).toEqual({ model: 'gpt-6.3-astra', reasoning_effort: 'max' });

    expect(normalizeProviderRequest({ model: 'glm-5', reasoning: { effort: 'persistent' } }, {
      harness: 'codex',
      protocol: 'openai-responses',
      upstreamBase: 'https://open.bigmodel.cn/api/v1',
      model: 'glm-5',
    })).toEqual({ model: 'glm-5', reasoning: { effort: 'max' } });

    expect(normalizeProviderRequest({ model: 'doubao-seed', reasoning: { effort: 'persistent' } }, {
      harness: 'codex',
      protocol: 'openai-responses',
      upstreamBase: 'https://ark.cn-beijing.volces.com/api/plan/v3',
      model: 'doubao-seed',
    })).toEqual({ model: 'doubao-seed', reasoning: { effort: 'max' } });

    expect(normalizeProviderRequest({ model: 'muse-spark-1.3', reasoning: { effort: 'persistent' } }, {
      harness: 'codex',
      protocol: 'openai-responses',
      upstreamBase: 'https://api.meta.ai/v1',
      model: 'muse-spark-1.3',
    })).toEqual({ model: 'muse-spark-1.3', reasoning: { effort: 'max' } });

    expect(normalizeProviderRequest({ model: 'mimo-v2.6-pro', reasoning_effort: 'persistent' }, {
      harness: 'pi',
      protocol: 'openai-chat',
      upstreamBase: 'https://api.xiaomimimo.com/v1',
      model: 'mimo-v2.6-pro',
    })).toEqual({ model: 'mimo-v2.6-pro', thinking: { type: 'enabled' } });

    expect(mapReasoningEffort({
      adapter: 'openai-responses',
      baseUrl: 'https://custom.example/v1',
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    }, 'model-a', 'persistent')).toBe('xhigh');

    expect(mapReasoningEffort({
      adapter: 'openai-responses',
      baseUrl: 'https://custom.example/v1',
      reasoningEfforts: ['low', 'high', 'persistent'],
    }, 'model-a', 'persistent')).toBe('persistent');

    expect(mapReasoningEffort({
      adapter: 'openai-responses',
      baseUrl: 'https://custom.example/v1',
      reasoningEffortMap: { max: 'high', persistent: 'xhigh' },
    }, 'model-a', 'persistent')).toBe('xhigh');
  });

  it.each([
    'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
  ])('normalizes Bailian Token Plan DeepSeek V4.1 Flash efforts and reasoning history on %s', upstreamBase => {
    for (const model of ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1214']) {
      const route = { harness: 'codex' as const, protocol: 'openai-chat' as const, upstreamBase, model };
      expect(chatCompatibilityCapabilities(route)).toMatchObject({
        reasoningField: 'reasoning_effort',
        reasoningHistoryField: 'reasoning_content',
        toolCallReasoningPlaceholder: true,
      });
      for (const [requested, expected] of [
        ['low', model.endsWith('-1214') && upstreamBase.includes('cn-beijing') ? 'high' : 'low'],
        ['medium', 'high'],
        ['high', 'high'],
        ['xhigh', 'high'],
        ['max', 'max'],
      ] as const) {
        expect(normalizeProviderRequest({ model, reasoning_effort: requested }, route)).toEqual({
          model,
          reasoning_effort: expected,
        });
      }
    }
  });
});
