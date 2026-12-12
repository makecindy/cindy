import { describe, expect, it } from 'vitest';

import {
  activePiHistoryFromTree,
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
    { spelling: 'the BadRequest.TooLarge error type', errorMessage: '400 {"error":{"message":"Bad Request","type":"BadRequest.TooLarge"}}', requestTooLarge: true },
    { spelling: 'the max-bytes request-body wording', errorMessage: '400 {"error":{"message":"Exceeded limit on max bytes to request body : 16777216"}}', requestTooLarge: true },
    { spelling: 'an unrelated transport failure', errorMessage: 'upstream returned 502 Bad Gateway', requestTooLarge: false },
  ])('scores $spelling as requestTooLarge=$requestTooLarge', ({ errorMessage, requestTooLarge }) => {
    expect(piRetryBranch(retryTree([{
      type: 'message', message: { role: 'assistant', stopReason: 'error', content: [], errorMessage },
    }]), '0')).toEqual({ parentId: null, requestTooLarge });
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
  it('restores internal plan calls with their rejection and executed result', () => {
    const cases = [
      {
        name: 'TodoWrite', neutral: 'pi:todo_write',
        arguments: { todos: [{ content: 'Step', status: 'pending' }] },
        details: { cindyTodos: [{ content: 'Step', status: 'completed' }] },
        executed: { todos: [{ content: 'Step', status: 'completed' }] },
      },
      {
        name: 'update_plan', neutral: 'pi:update_plan',
        arguments: { plan: [{ step: 'Step', status: 'pending' }] },
        details: { cindyPlan: [{ step: 'Step', status: 'completed' }] },
        executed: { plan: [{ step: 'Step', status: 'completed' }] },
      },
    ];
    for (const { name, neutral, arguments: callArguments, details, executed } of cases) {
      const data = structuredClone(treeData);
      const block = data.tree[0].children[0].entry.message.content[2];
      Object.assign(block, { name, arguments: callArguments });
      const result = data.tree[0].children[0].children[0].entry.message;
      Object.assign(result, { toolName: name, isError: true, details });
      const rejected = activePiHistoryFromTree(data, normalizePiSessionTree(data));
      expect(rejected.find(message => message.role === 'tool_use')?.content).toMatchObject({
        toolName: neutral, input: callArguments,
      });
      Object.assign(result, { isError: false });
      const accepted = activePiHistoryFromTree(data, normalizePiSessionTree(data));
      expect(accepted.find(message => message.role === 'tool_use')?.content).toMatchObject({
        toolName: name, input: executed,
      });
    }
    const denied = structuredClone(treeData);
    const deniedBlock = denied.tree[0].children[0].entry.message.content[2];
    Object.assign(deniedBlock, { name: 'TodoWrite', arguments: { todos: [{ content: 'Denied', status: 'pending' }] } });
    const deniedResult = denied.tree[0].children[0].children[0].entry.message;
    Object.assign(deniedResult, { toolName: 'TodoWrite', isError: true, details: undefined });
    const restored = activePiHistoryFromTree(denied, normalizePiSessionTree(denied));
    expect(restored.find(message => message.role === 'tool_use')?.content).toMatchObject({
      toolName: 'pi:todo_write', input: { todos: [{ content: 'Denied', status: 'pending' }] },
    });
  });

  it('pairs reused tool call ids with their own results', () => {
    type Node = {
      entry: { type: string; id: string; parentId: string | null; timestamp: string; message: unknown };
      children: Node[];
    };
    const node = (id: string, parentId: string | null, message: unknown): Node => ({
      entry: { type: 'message', id, parentId, timestamp: '2026-12-07T00:00:00.000Z', message },
      children: [],
    });
    const call = (text: string) => ({
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'dup', name: 'TodoWrite', arguments: { todos: [{ content: text, status: 'pending' }] } }],
    });
    const result = (text: string) => ({
      role: 'toolResult', toolCallId: 'dup', toolName: 'TodoWrite', isError: false,
      details: { cindyTodos: [{ content: text, status: 'completed' }] },
      content: [{ type: 'text', text: 'ok' }],
    });
    const user = node('u', null, { role: 'user', content: 'go' });
    const first = node('a1', 'u', call('First'));
    const firstResult = node('r1', 'a1', result('First'));
    const second = node('a2', 'r1', call('Second'));
    const secondResult = node('r2', 'a2', result('Second'));
    user.children.push(first);
    first.children.push(firstResult);
    firstResult.children.push(second);
    second.children.push(secondResult);
    const data = { leafId: 'r2', tree: [user] };
    const rows = activePiHistoryFromTree(data, normalizePiSessionTree(data))
      .filter(message => message.role === 'tool_use');
    expect(rows.map(row => row.content)).toEqual([
      { toolUseId: 'dup', toolName: 'TodoWrite', input: { todos: [{ content: 'First', status: 'completed' }] } },
      { toolUseId: 'dup', toolName: 'TodoWrite', input: { todos: [{ content: 'Second', status: 'completed' }] } },
    ]);
  });

  it('keeps native-plan-owned plan calls out of the restored plan surface', () => {
    type Node = {
      entry: { type: string; id: string; parentId: string | null; timestamp: string; message?: unknown; customType?: string };
      children: Node[];
    };
    const node = (id: string, parentId: string | null, message: unknown): Node => ({
      entry: { type: 'message', id, parentId, timestamp: '2026-12-07T00:00:00.000Z', message },
      children: [],
    });
    const call = (text: string) => ({
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'dup', name: 'TodoWrite', arguments: { todos: [{ content: text, status: 'pending' }] } }],
    });
    const result = (text: string) => ({
      role: 'toolResult', toolCallId: 'dup', toolName: 'TodoWrite', isError: false,
      details: { cindyTodos: [{ content: text, status: 'completed' }] },
      content: [{ type: 'text', text: 'ok' }],
    });
    const custom = (id: string, parentId: string, customType: string): Node => ({
      entry: { type: 'custom_message', id, parentId, timestamp: '2026-12-07T00:00:00.000Z', customType },
      children: [],
    });
    const user = node('u', null, { role: 'user', content: 'go' });
    const execute = custom('e', 'u', 'plan-mode-execute');
    const owned = node('a1', 'e', call('Owned'));
    const ownedResult = node('r1', 'a1', result('Owned'));
    const foreign = node('f', 'r1', {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'other', name: 'TodoWrite', arguments: { todos: [{ content: 'Foreign', status: 'pending' }] } }],
    });
    const foreignResult = node('fr', 'f', {
      role: 'toolResult', toolCallId: 'other', toolName: 'TodoWrite', isError: false,
      content: [{ type: 'text', text: 'ok' }],
    });
    const complete = custom('c', 'fr', 'plan-complete');
    const free = node('a2', 'c', call('Free'));
    const freeResult = node('r2', 'a2', result('Free'));
    user.children.push(execute);
    execute.children.push(owned);
    owned.children.push(ownedResult);
    ownedResult.children.push(foreign);
    foreign.children.push(foreignResult);
    foreignResult.children.push(complete);
    complete.children.push(free);
    free.children.push(freeResult);
    const data = { leafId: 'r2', tree: [user] };
    const rows = activePiHistoryFromTree(data, normalizePiSessionTree(data))
      .filter(message => message.role === 'tool_use');
    expect(rows.map(row => row.content)).toEqual([
      { toolUseId: 'dup', toolName: 'pi:todo_write', input: { todos: [{ content: 'Owned', status: 'pending' }] } },
      { toolUseId: 'other', toolName: 'TodoWrite', input: { todos: [{ content: 'Foreign', status: 'pending' }] } },
      { toolUseId: 'dup', toolName: 'TodoWrite', input: { todos: [{ content: 'Free', status: 'completed' }] } },
    ]);
    const anchored = { leafId: 'a1', tree: [user] };
    const anchoredRows = activePiHistoryFromTree(anchored, normalizePiSessionTree(anchored))
      .filter(message => message.role === 'tool_use');
    expect(anchoredRows.map(row => row.content)).toEqual([
      { toolUseId: 'dup', toolName: 'pi:todo_write', input: { todos: [{ content: 'Owned', status: 'pending' }] } },
    ]);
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

  it('drops malformed nodes rather than exposing arbitrary raw entry data', () => {
    expect(normalizePiSessionTree({ tree: [{ entry: { type: 'message' }, children: [] }] })).toEqual({
      roots: [], leafId: null, activePathIds: [],
    });
  });
});
