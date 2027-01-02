import { describe, expect, it } from 'vitest';
import { isInputItemLimitRejection } from '@cindy/maker-shared/context-overflow-error';

import {
  activePiHistoryFromTree,
  activePiUserEntryIdsFromTree,
  normalizePiSessionTree,
  piContextTokensFromTree,
  piRetryBranch,
  userDraftTextFromPiEntry,
} from '../session-tree.js';

const treeData = {
  leafId: 'tool-result',
  tree: [
    {
      entry: {
        type: 'message', id: 'root-user', parentId: null, timestamp: '2026-07-31T01:00:00.000Z',
        message: { role: 'user', content: 'Fix the bug' },
      },
      label: 'start',
      children: [
        {
          entry: {
            type: 'message', id: 'assistant-a', parentId: 'root-user', timestamp: '2026-07-31T01:00:01.000Z',
            message: {
              role: 'assistant', model: 'gpt-test', stopReason: 'toolUse',
              usage: { input: 23, output: 7, cacheRead: 41, cacheWrite: 5 },
              content: [
                { type: 'thinking', thinking: 'Inspect first' },
                { type: 'text', text: 'I will inspect it.' },
                { type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'a.ts' } },
              ],
            },
          },
          children: [
            {
              entry: {
                type: 'message', id: 'tool-result', parentId: 'assistant-a', timestamp: '2026-07-31T01:00:02.000Z',
                message: {
                  role: 'toolResult', toolCallId: 'call-1', toolName: 'read',
                  content: [{ type: 'text', text: 'file body' }],
                },
              },
              children: [],
            },
            {
              entry: {
                type: 'message', id: 'abandoned-user', parentId: 'assistant-a', timestamp: '2026-07-31T01:00:03.000Z',
                message: { role: 'user', content: 'Try another way' },
              },
              children: [],
            },
          ],
        },
      ],
    },
  ],
};

describe('pi session tree adapter', () => {
  function retryTree(tail: Array<Record<string, unknown>>) {
    const entries = [
      { type: 'message', message: { role: 'user', content: 'retry me' } },
      ...tail,
    ];
    const nodes = entries.map((entry, i) => ({
      entry: { ...entry, id: String(i), parentId: i ? String(i - 1) : null },
      children: [] as unknown[],
    }));
    nodes.forEach((node, i) => { if (i) nodes[i - 1].children.push(node); });
    return { tree: [nodes[0]], leafId: String(nodes.length - 1) };
  }
  const emptyFailure = {
    type: 'message', message: {
      role: 'assistant', stopReason: 'error', content: [], errorMessage: '413 length limit exceeded',
    },
  };
  const settings = [
    { type: 'model_change', provider: 'local', modelId: 'replacement' },
    { type: 'thinking_level_change', thinkingLevel: 'high' },
  ];

  it('allows model and effort changes around an empty failure without mutating history', () => {
    const tree = retryTree([...settings, emptyFailure, ...settings]);
    const before = structuredClone(tree);
    expect(piRetryBranch(tree, '0')).toEqual({ parentId: null, requestTooLarge: true });
    expect(tree).toEqual(before);
  });

  it('does not mistake settings alone for a failed response', () => {
    expect(() => piRetryBranch(retryTree(settings), '0')).toThrow('no failed response');
  });

  it('allows omission context edits around repeated empty failures', () => {
    const omit = { type: 'context_edit', targetId: 'failed', replacement: null };
    expect(piRetryBranch(retryTree([emptyFailure, omit, emptyFailure, omit]), '0')).toEqual({
      parentId: null,
      requestTooLarge: true,
    });
  });

  it('does not treat an omission edit alone as a failed response', () => {
    expect(() => piRetryBranch(retryTree([{ type: 'context_edit', targetId: '0', replacement: null }]), '0'))
      .toThrow('no failed response');
  });

  it.each([
    { spelling: 'the proxy fallback', errorMessage: 'Upstream rejected this request as too large.', requestTooLarge: true },
    { spelling: 'a JSON error detail', errorMessage: 'Request body too large', requestTooLarge: true },
    { spelling: 'a gzip 413 detail', errorMessage: 'The upstream request is too large.', requestTooLarge: true },
    { spelling: 'a request size error', errorMessage: 'request too large', requestTooLarge: true },
    { spelling: 'a plain response', errorMessage: 'Payload Too Large', requestTooLarge: true },
    { spelling: 'the post-recovery budget', errorMessage: 'Request text exceeds the local 32 MiB request budget after image recovery.', requestTooLarge: true },
    { spelling: 'an unrelated upload', errorMessage: 'upload failed: Payload Too Large', requestTooLarge: false },
    { spelling: 'a below-limit proxy message', errorMessage: 'request body too large: 10 bytes exceeds proxy limit of 100 bytes', requestTooLarge: false },
    { spelling: 'an exact byte count at the proxy limit', errorMessage: 'request body too large: 100 bytes exceeds proxy limit of 100 bytes', requestTooLarge: false },
    { spelling: 'a strict lower bound at the proxy limit', errorMessage: 'request body too large: >100 bytes exceeds proxy limit of 100 bytes', requestTooLarge: true },
    { spelling: 'the BadRequest.TooLarge error type', errorMessage: '400 {"error":{"message":"Bad Request","type":"BadRequest.TooLarge"}}', requestTooLarge: true },
    { spelling: 'the max-bytes request-body wording', errorMessage: '400 {"error":{"message":"Exceeded limit on max bytes to request body : 16777216"}}', requestTooLarge: true },
    { spelling: 'the decoded body exceeds bytes wording', errorMessage: '400 {"error":{"message":"[invalid_request_error] decoded body exceeds 50331648 bytes"}}', requestTooLarge: true },
    { spelling: 'a 502 mentioning decoded body bytes', errorMessage: '502 {"error":{"message":"decoded body exceeds 50331648 bytes"}}', requestTooLarge: false },
    { spelling: 'an unrelated transport failure', errorMessage: 'upstream returned 502 Bad Gateway', requestTooLarge: false },
  ])('scores $spelling as requestTooLarge=$requestTooLarge', ({ errorMessage, requestTooLarge }) => {
    expect(piRetryBranch(retryTree([{
      type: 'message', message: { role: 'assistant', stopReason: 'error', content: [], errorMessage },
    }]), '0')).toEqual({ parentId: null, requestTooLarge });
  });

  const itemLimitText = 'The parameter `input` specified in the request are not valid: Invalid input: Maximum of 1000 items allowed in input. Request id: req-synthetic-1';
  const itemLimitJson = '400: ' + JSON.stringify({ code: 'InvalidParameter', message: itemLimitText, param: '', type: 'BadRequest' });

  it.each([
    { spelling: 'the 400 InvalidParameter text form', errorMessage: '400 InvalidParameter: ' + itemLimitText, requestTooLarge: true },
    { spelling: 'the API Error prefixed item limit', errorMessage: 'API Error: 400 Invalid input: Maximum of 256 items allowed in input.', requestTooLarge: true },
    { spelling: 'the lowercase API Error prefixed item limit', errorMessage: 'API Error: 400 Invalid input: maximum of 32 items allowed in input.', requestTooLarge: true },
    { spelling: 'a nested gateway JSON item limit', errorMessage: 'OpenAI API error (400): ' + JSON.stringify({ message: 'Gateway - ' + JSON.stringify({ error: { message: 'Invalid input: maximum of 91 items allowed in input.' } }) }), requestTooLarge: true },
    { spelling: 'a user_message alongside the error message', errorMessage: '400: ' + JSON.stringify({ user_message: 'Request failed', error: { message: 'Invalid input: Maximum of 1000 items allowed in input.' } }), requestTooLarge: true },
    { spelling: 'a nested input field', errorMessage: '400 Invalid input: Maximum of 1000 items allowed in input.images.', requestTooLarge: false },
    { spelling: 'a lowercase OpenAI prefix', errorMessage: 'openai API error (400): ' + JSON.stringify({ message: 'Invalid input: Maximum of 1000 items allowed in input.' }), requestTooLarge: false },
    { spelling: 'a nested 429 under a 400 prefix', errorMessage: '400: ' + JSON.stringify({ message: '429 Too Many Requests - ' + JSON.stringify({ error: { message: 'Invalid input: Maximum of 1000 items allowed in input.' } }) }), requestTooLarge: false },
    { spelling: 'a bare nested 429', errorMessage: JSON.stringify({ message: '429 Too Many Requests - ' + JSON.stringify({ error: { message: 'Invalid input: Maximum of 1000 items allowed in input.' } }) }), requestTooLarge: false },
    { spelling: 'an item limit quoted inside surrounding text', errorMessage: '400: ' + JSON.stringify({ message: 'tool failed: {"message":"Invalid input: Maximum of 1000 items allowed in input."} while parsing' }), requestTooLarge: false },
    { spelling: 'an item limit embedded in another field error', errorMessage: '400: ' + JSON.stringify({ error: { message: 'The parameter `tools` is invalid: {"message":"Invalid input: Maximum of 1000 items allowed in input."}' } }), requestTooLarge: false },
    { spelling: 'an item limit under another API error prefix inside the message', errorMessage: 'OpenAI API error (400): ' + JSON.stringify({ message: 'Other API error (400): {"message":"Invalid input: Maximum of 1000 items allowed in input."}' }), requestTooLarge: false },
    { spelling: 'a limit for input attachments', errorMessage: 'Invalid input: Maximum of 1000 items allowed in input attachments.', requestTooLarge: false },
    { spelling: 'the JSON input item limit', errorMessage: itemLimitJson, requestTooLarge: true },
    { spelling: 'the plain-text input item limit', errorMessage: itemLimitText, requestTooLarge: true },
    { spelling: 'the bare input item limit', errorMessage: '400 Invalid input: Maximum of 2048 items allowed in input.', requestTooLarge: true },
    { spelling: 'an enveloped input item limit', errorMessage: '400 ' + JSON.stringify({ error: { message: 'Invalid input: Maximum of 1000 items allowed in input.' } }), requestTooLarge: true },
    { spelling: 'the OpenAI Responses JSON form', errorMessage: 'OpenAI API error (400): ' + itemLimitJson.slice(5), requestTooLarge: true },
    { spelling: 'the Azure Responses JSON form', errorMessage: 'Azure OpenAI API error (400): ' + JSON.stringify({ error: { message: itemLimitText } }), requestTooLarge: true },
    { spelling: 'another OpenAI Responses 400', errorMessage: 'OpenAI API error (400): ' + JSON.stringify({ message: 'Invalid input: expected string' }), requestTooLarge: false },
    { spelling: 'an OpenAI Responses nested field limit', errorMessage: 'OpenAI API error (400): ' + JSON.stringify({ message: 'Invalid input: Maximum of 1000 items allowed in input.images.' }), requestTooLarge: false },
    { spelling: 'an OpenAI Responses limit outside the message', errorMessage: 'OpenAI API error (400): ' + JSON.stringify({ message: 'Bad request', debug: itemLimitText }), requestTooLarge: false },
    { spelling: 'an OpenAI Responses limit without a structured body', errorMessage: 'OpenAI API error (400): ' + itemLimitText, requestTooLarge: false },
    { spelling: 'an OpenAI Responses limit under status 429', errorMessage: 'OpenAI API error (429): ' + itemLimitJson.slice(5), requestTooLarge: false },
    { spelling: 'an unknown provider prefix', errorMessage: 'Other API error (400): ' + itemLimitJson.slice(5), requestTooLarge: false },
    { spelling: 'a quoted OpenAI Responses failure', errorMessage: 'tool failed: OpenAI API error (400): ' + itemLimitJson.slice(5), requestTooLarge: false },
    { spelling: 'a truncated OpenAI Responses body', errorMessage: 'OpenAI API error (400): ' + itemLimitJson.slice(5, 120), requestTooLarge: false },
    { spelling: 'another invalid input parameter', errorMessage: '400: ' + JSON.stringify({ code: 'InvalidParameter', message: 'The parameter `input` specified in the request are not valid: Invalid input: expected string', type: 'BadRequest' }), requestTooLarge: false },
    { spelling: 'an item limit under a non-400 status', errorMessage: '429: ' + JSON.stringify({ message: itemLimitText }), requestTooLarge: false },
    { spelling: 'an item limit quoted inside another failure', errorMessage: 'tool failed: ' + itemLimitText, requestTooLarge: false },
    { spelling: 'an item limit for another field', errorMessage: '400 Invalid input: Maximum of 1000 items allowed in tools.', requestTooLarge: false },
    { spelling: 'a truncated JSON item limit', errorMessage: itemLimitJson.slice(0, 120), requestTooLarge: false },
  ])('scores $spelling as requestTooLarge=$requestTooLarge', ({ errorMessage, requestTooLarge }) => {
    expect(piRetryBranch(retryTree([{
      type: 'message', message: { role: 'assistant', stopReason: 'error', content: [], errorMessage },
    }]), '0')).toEqual({ parentId: null, requestTooLarge });
    expect(isInputItemLimitRejection(errorMessage)).toBe(requestTooLarge);
  });

  const cindyLimit = 'cindy API error (400): ' + itemLimitJson.slice(5);
  const bareLimit = 'Invalid input: Maximum of 1000 items allowed in input.';
  const switched = (provider: string) => ({ type: 'model_change', provider, modelId: 'm' });
  it.each([
    { spelling: 'the matching gateway', provider: 'cindy', errorMessage: cindyLimit, requestTooLarge: true },
    { spelling: 'the matching custom provider', provider: 'gw.a+b', errorMessage: cindyLimit.replace('cindy', 'gw.a+b'), requestTooLarge: true },
    { spelling: 'the selected Other provider', provider: 'Other', errorMessage: cindyLimit.replace('cindy', 'Other'), requestTooLarge: true },
    { spelling: 'the matching gateway text body', provider: 'cindy', errorMessage: 'cindy API error (400): 400 ' + bareLimit, requestTooLarge: true },
    { spelling: 'the OpenAI text body', provider: 'openai', errorMessage: 'OpenAI API error (400): 400 ' + bareLimit, requestTooLarge: true },
    { spelling: 'the Azure text body', provider: 'az', errorMessage: 'Azure OpenAI API error (400): 400 ' + bareLimit, requestTooLarge: true },
    { spelling: 'the same provider after a model change', provider: 'cindy', errorMessage: cindyLimit, after: [switched('cindy')], requestTooLarge: true },
    { spelling: 'a provider changed after the failure', provider: 'cindy', errorMessage: cindyLimit, after: [switched('gw')], requestTooLarge: false },
    { spelling: 'a gateway failure without a provider', provider: undefined, errorMessage: cindyLimit, requestTooLarge: false },
    { spelling: 'an empty provider', provider: '', errorMessage: cindyLimit.replace('cindy', ''), requestTooLarge: false },
    { spelling: 'a different provider', provider: 'gw', errorMessage: cindyLimit, requestTooLarge: false },
    { spelling: 'a lowercase OpenAI prefix for another provider', provider: 'gw', errorMessage: 'openai API error (400): ' + JSON.stringify({ message: bareLimit }), requestTooLarge: false },
    { spelling: 'a provider that is only a prefix', provider: 'cin', errorMessage: cindyLimit, requestTooLarge: false },
    { spelling: 'a provider used as a pattern', provider: 'c.ndy', errorMessage: cindyLimit, requestTooLarge: false },
    { spelling: 'a different provider case', provider: 'Cindy', errorMessage: cindyLimit, requestTooLarge: false },
    { spelling: 'a quoted gateway failure', provider: 'cindy', errorMessage: 'tool failed: ' + cindyLimit, requestTooLarge: false },
    { spelling: 'a gateway 429', provider: 'cindy', errorMessage: cindyLimit.replace('(400)', '(429)'), requestTooLarge: false },
    { spelling: 'a gateway text body under 429', provider: 'cindy', errorMessage: 'cindy API error (400): 429 ' + bareLimit, requestTooLarge: false },
    { spelling: 'another gateway JSON 400', provider: 'cindy', errorMessage: 'cindy API error (400): {"message":"Invalid input: expected string"}', requestTooLarge: false },
    { spelling: 'another gateway text 400', provider: 'cindy', errorMessage: 'cindy API error (400): 400 Invalid input: expected string', requestTooLarge: false },
    { spelling: 'a gateway nested field limit', provider: 'cindy', errorMessage: 'cindy API error (400): 400 Invalid input: Maximum of 1000 items allowed in input.images.', requestTooLarge: false },
  ])('checks the current provider for $spelling as requestTooLarge=$requestTooLarge', ({ provider, errorMessage, after, requestTooLarge }) => {
    expect(piRetryBranch(retryTree([
      { type: 'message', message: { role: 'assistant', stopReason: 'error', content: [], provider, errorMessage } },
      ...(after ?? []),
    ]), '0')).toEqual({ parentId: null, requestTooLarge });
  });

  it('marks requestTooLarge when both an input item limit and a 400 body limit appear on the failed branch', () => {
    const bodyLimit400 = '400 {"error":{"message":"[invalid_request_error] decoded body exceeds 50331648 bytes"}}';
    expect(piRetryBranch(retryTree([
      { type: 'message', message: { role: 'assistant', stopReason: 'error', content: [], provider: 'cindy', errorMessage: cindyLimit } },
      { type: 'message', message: { role: 'assistant', stopReason: 'error', content: [], provider: 'cindy', errorMessage: bodyLimit400 } },
    ]), '0')).toEqual({ parentId: null, requestTooLarge: true });
    expect(piRetryBranch(retryTree([
      { type: 'message', message: { role: 'assistant', stopReason: 'error', content: [], provider: 'cindy', errorMessage: cindyLimit } },
      switched('gw'),
      { type: 'message', message: { role: 'assistant', stopReason: 'error', content: [], provider: 'gw', errorMessage: bodyLimit400 } },
    ]), '0')).toEqual({ parentId: null, requestTooLarge: true });
  });

  it.each([
    { output: 'text', content: [{ type: 'text', text: 'partial answer' }] },
    { output: 'tool', content: [{ type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'touch done' } }] },
  ])('does not retry an input item limit failure that already produced $output', ({ content }) => {
    expect(() => piRetryBranch(retryTree([{
      type: 'message', message: { role: 'assistant', stopReason: 'error', content, errorMessage: itemLimitJson },
    }]), '0')).toThrow('discard output or session state');
    expect(() => piRetryBranch(retryTree([
      { type: 'message', message: { role: 'assistant', stopReason: 'toolUse', content } },
      { type: 'message', message: { role: 'toolResult', toolCallId: 'call-1', content: [] } },
      { type: 'message', message: { role: 'assistant', stopReason: 'error', content: [], errorMessage: itemLimitText } },
    ]), '0')).toThrow('discard output or session state');
  });

  it('still protects a context edit that replaces message content', () => {
    expect(() => piRetryBranch(retryTree([
      emptyFailure,
      { type: 'context_edit', targetId: '1', replacement: 'rewritten' },
    ]), '0')).toThrow('discard output or session state');
  });

  it.each([
    { type: 'message', message: { role: 'assistant', stopReason: 'error', content: [{ type: 'text', text: 'partial' }] } },
    { type: 'message', message: { role: 'assistant', stopReason: 'error', content: [{ type: 'toolCall', name: 'bash' }] } },
    { type: 'message', message: { role: 'toolResult', content: [] } },
    { type: 'custom', customType: 'plan-state' },
    { type: 'compaction', summary: 'progress' },
  ])('still protects output and other session state after settings changes: %j', entry => {
    expect(() => piRetryBranch(retryTree([emptyFailure, ...settings, entry]), '0'))
      .toThrow('discard output or session state');
  });

  it('distinguishes a native extension call from old and new Cindy subagent calls', () => {
    const toolCall = (id: string, name: string) => ({
      type: 'toolCall', id, name, arguments: {},
    });
    const data = retryTree([
      { type: 'message', message: { role: 'assistant', content: [toolCall('same-call-id', 'subagent')] } },
      { type: 'message', message: { role: 'assistant', content: [
        toolCall('same-call-id', 'subagent'), toolCall('built-in', 'cindy_subagent'),
      ] } },
      { type: 'custom', customType: 'cindy-native-subagent-call', data: { toolCallId: 'same-call-id' } },
      { type: 'message', message: { role: 'toolResult', toolCallId: 'same-call-id', content: 'extension result' } },
    ]);
    const snapshot = normalizePiSessionTree(data);
    expect(snapshot.activePathIds).toEqual(['0', '1', '2', '4']);
    expect(snapshot.roots[0].children[0].children[0].children).toEqual([
      expect.objectContaining({ id: '4', parentId: '2', role: 'tool' }),
    ]);
    expect(normalizePiSessionTree({ ...data, leafId: '3' }).leafId).toBe('2');
    const expectedCalls = [
      { toolUseId: 'same-call-id', toolName: 'subagent', input: {} },
      { toolUseId: 'same-call-id', toolName: 'dynamic:subagent', input: {} },
      { toolUseId: 'built-in', toolName: 'subagent', input: {} },
    ];
    for (const leafId of ['4', '2']) {
      expect(activePiHistoryFromTree({ ...data, leafId }).filter(message => message.role === 'tool_use')
        .map(message => message.content)).toEqual(expectedCalls);
    }
  });

  it('restores gateway calls using the same tool contract as live events', () => {
    const data = structuredClone(treeData);
    const block = data.tree[0].children[0].entry.message.content[2];
    Object.assign(block, { name: 'cindy_mcp_call_tool', arguments: {
      server: 'cindy', tool: 'ghost_call', args: { ghost_id: 'demo', tool: 'show' },
    } });
    const history = activePiHistoryFromTree(data, normalizePiSessionTree(data));
    expect(history.find(m => m.role === 'tool_use')?.content).toEqual({
      toolUseId: 'call-1', toolName: 'mcp:cindy:ghost_call', input: { ghost_id: 'demo', tool: 'show' },
    });
  });
  it('normalizes branches and derives the active root-to-leaf path', () => {
    const snapshot = normalizePiSessionTree(treeData);
    expect(snapshot.leafId).toBe('tool-result');
    expect(snapshot.activePathIds).toEqual(['root-user', 'assistant-a', 'tool-result']);
    expect(snapshot.roots[0]).toMatchObject({
      id: 'root-user', role: 'user', preview: 'Fix the bug', label: 'start',
    });
    expect(snapshot.roots[0].children[0].children).toHaveLength(2);
  });

  it('rebuilds only the active path with deterministic ids and ordered blocks', () => {
    const snapshot = normalizePiSessionTree(treeData);
    const history = activePiHistoryFromTree(treeData, snapshot);
    expect(history.map((message) => message.role)).toEqual([
      'user', 'thinking', 'assistant', 'tool_use', 'tool_result',
    ]);
    expect(history.map((message) => message.clientId)).toEqual([
      'pi-tree-root-user-user',
      'pi-tree-assistant-a-thinking-0',
      'pi-tree-assistant-a-text-1',
      'pi-tree-assistant-a-tool-2',
      'pi-tree-tool-result-result',
    ]);
    expect(history[3]).toMatchObject({ toolUseId: 'call-1' });
    expect(history[4].content).toBe('file body');
    expect(history.every((message, index) => index === 0 || message.createdAt > history[index - 1].createdAt)).toBe(true);
  });

  it('extracts a selected user prompt for composer restoration', () => {
    expect(userDraftTextFromPiEntry(treeData.tree[0].entry)).toBe('Fix the bug');
    expect(userDraftTextFromPiEntry(treeData.tree[0].children[0].entry)).toBeUndefined();
  });

  it('restores context usage from the last active assistant call', () => {
    expect(piContextTokensFromTree(treeData)).toBe(69);
  });

  it('retains the last positive usage across failed empty responses on the active branch', () => {
    const usage = { type: 'message', message: { role: 'assistant', usage: { input: 180_000 } } };
    const failed = { ...emptyFailure, message: { ...emptyFailure.message, usage: { input: 0, cacheRead: 0, cacheWrite: 0 } } };
    expect(piContextTokensFromTree(retryTree([usage, failed, failed]))).toBe(180_000);
    expect(piContextTokensFromTree(retryTree([failed]))).toBe(0);
    expect(piContextTokensFromTree(retryTree([usage, { type: 'compaction' }, failed]))).toBe(0);
    expect(piContextTokensFromTree(retryTree([usage, { type: 'compaction' },
      { type: 'message', message: { role: 'assistant', usage: { input: 12_000 } } }, failed]))).toBe(12_000);
  });

  it.each([
    { format: 'text', errorMessage: 'request (47011 tokens) exceeds the available context size (40960 tokens)' },
    { format: 'json', errorMessage: JSON.stringify({ error: {
      type: 'exceed_context_size_error', n_prompt_tokens: 47_011, n_ctx: 40_960,
    } }) },
  ])('restores a newer $format rejection measurement within the active compaction boundary', ({ errorMessage }) => {
    const usage = { type: 'message', message: { role: 'assistant', usage: { input: 33_375 } } };
    const rejection = { type: 'message', message: { role: 'assistant', stopReason: 'error', errorMessage, usage: { input: 0 } } };
    expect(piContextTokensFromTree(retryTree([usage, rejection, emptyFailure]))).toBe(47_011);
    for (const type of ['compaction', 'branch_summary']) {
      expect(piContextTokensFromTree(retryTree([usage, rejection, { type }, emptyFailure]))).toBe(0);
    }
    const smaller = { type: 'message', message: { role: 'assistant', usage: { input: 12_000 } } };
    expect(piContextTokensFromTree(retryTree([usage, rejection, smaller, emptyFailure]))).toBe(12_000);
    expect(piContextTokensFromTree(retryTree([usage, { ...rejection,
      message: { ...rejection.message, stopReason: 'stop' } }]))).toBe(33_375);
  });

  it('drops malformed nodes rather than exposing arbitrary raw entry data', () => {
    expect(normalizePiSessionTree({ tree: [{ entry: { type: 'message' }, children: [] }] })).toEqual({
      roots: [], leafId: null, activePathIds: [],
    });
  });

  it('extracts active-branch user entry ids while ignoring abandoned branches and keeping image-only turns', () => {
    const branchedTree = {
      leafId: 'a3-ok',
      tree: [
        {
          entry: { type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'first' } },
          children: [
            {
              entry: { type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', content: [] } },
              children: [
                {
                  entry: {
                    type: 'message',
                    id: 'u2-img',
                    parentId: 'a1',
                    message: { role: 'user', content: [{ type: 'image', data: 'abc', mimeType: 'image/png' }] },
                  },
                  children: [
                    {
                      entry: { type: 'message', id: 'a2', parentId: 'u2-img', message: { role: 'assistant', content: [] } },
                      children: [
                        {
                          entry: { type: 'message', id: 'u3-failed', parentId: 'a2', message: { role: 'user', content: 'third' } },
                          children: [
                            {
                              entry: {
                                type: 'message',
                                id: 'a3-failed',
                                parentId: 'u3-failed',
                                message: { role: 'assistant', stopReason: 'error', content: [] },
                              },
                              children: [],
                            },
                          ],
                        },
                        {
                          entry: { type: 'compaction', id: 'c1', parentId: 'a2', summary: 'summary' },
                          children: [
                            {
                              entry: { type: 'message', id: 'u3-ok', parentId: 'c1', message: { role: 'user', content: 'third' } },
                              children: [
                                {
                                  entry: { type: 'message', id: 'a3-ok', parentId: 'u3-ok', message: { role: 'assistant', content: [] } },
                                  children: [],
                                },
                              ],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    expect(activePiUserEntryIdsFromTree(branchedTree)).toEqual(['u1', 'u2-img', 'u3-ok']);
    expect(activePiUserEntryIdsFromTree(treeData)).toEqual(['root-user']);
  });

  it('traverses a 10,000-entry linear tree iteratively without stack overflow and preserves parent links across hidden subagent entries', () => {
    const total = 10_000;
    let current: { entry: Record<string, unknown>; children: unknown[] } | null = null;
    const expectedUserIds: string[] = [];
    for (let i = total - 1; i >= 0; i -= 1) {
      const id = `e-${i}`;
      const parentId = i === 0 ? null : `e-${i - 1}`;
      const mod = i % 3;
      const entry = mod === 0
        ? { type: 'message', id, parentId, message: { role: 'user', content: `u${i}` } }
        : mod === 1
          ? { type: 'custom', id, parentId, customType: 'cindy-native-subagent-call', data: { toolCallId: `tc-${i}` } }
          : { type: 'message', id, parentId, message: { role: 'assistant', content: [] } };
      if (mod === 0) expectedUserIds.push(id);
      current = { entry, children: current ? [current] : [] };
    }
    expectedUserIds.reverse();
    const deepTree = { leafId: `e-${total - 1}`, tree: current ? [current] : [] };
    const result = activePiUserEntryIdsFromTree(deepTree);
    expect(result).toHaveLength(expectedUserIds.length);
    expect(result[0]).toBe(expectedUserIds[0]);
    expect(result.at(-1)).toBe(expectedUserIds.at(-1));
    expect(result).toEqual(expectedUserIds);
  });
});
