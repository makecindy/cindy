import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  normalizeClaudeJsonlToolIdsText,
  normalizeClaudeSessionJsonlToolIds,
} from '../jsonl-tool-id-normalize.js';

function assistantEntry(uuid: string, blocks: unknown[], parentUuid?: string): string {
  return JSON.stringify({
    type: 'assistant',
    uuid,
    ...(parentUuid ? { parentUuid } : {}),
    message: { role: 'assistant', content: blocks },
  });
}

function userEntry(
  uuid: string,
  blocks: unknown[],
  parentUuid?: string,
  sourceToolAssistantUUID?: string,
): string {
  return JSON.stringify({
    type: 'user',
    uuid,
    ...(parentUuid ? { parentUuid } : {}),
    ...(sourceToolAssistantUUID ? { sourceToolAssistantUUID } : {}),
    message: { role: 'user', content: blocks },
  });
}

function toolUse(id: string, name = 'Bash'): Record<string, unknown> {
  return { type: 'tool_use', id, name, input: {} };
}

function toolResult(toolUseId: string, text = 'ok'): Record<string, unknown> {
  return { type: 'tool_result', tool_use_id: toolUseId, content: text };
}

function parseEntries(text: string): Array<Record<string, unknown>> {
  return text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function contentOf(entry: Record<string, unknown>): Array<Record<string, unknown>> {
  return (entry.message as Record<string, unknown>).content as Array<Record<string, unknown>>;
}

function allCallIds(text: string): string[] {
  const ids: string[] = [];
  for (const entry of parseEntries(text)) {
    const message = entry.message as Record<string, unknown> | undefined;
    if (!message || !Array.isArray(message.content)) continue;
    for (const b of message.content as Array<Record<string, unknown>>) {
      if (b.type === 'tool_use') ids.push(b.id as string);
    }
  }
  return ids;
}

it('preserves numeric call IDs across JSONL round trips and compacted results', () => {
  const text = [
    userEntry('u0', [toolResult('call_0007')]),
    assistantEntry('a1', [toolUse('call_9007199254740993')]),
    userEntry('u1', [toolResult('call_9007199254740993')]),
  ].join('\n') + '\n';
  const result = normalizeClaudeJsonlToolIdsText(text);
  expect(result.text).toBe(text);
  expect(result.changed).toBe(false);
});

it('still pairs duplicate call IDs and offsets tool sequences in mixed histories', () => {
  const text = [
    assistantEntry('a1', [toolUse('call_42'), toolUse('Bash_42')]),
    userEntry('u1', [toolResult('call_42'), toolResult('Bash_42')]),
    assistantEntry('a2', [toolUse('call_42')]),
    userEntry('u2', [toolResult('call_42')]),
  ].join('\n');
  const result = normalizeClaudeJsonlToolIdsText(text);
  const entries = parseEntries(result.text);
  expect(contentOf(entries[0]).map((block) => block.id)).toEqual(['call_42', 'Bash_x42']);
  expect(contentOf(entries[1]).map((block) => block.tool_use_id)).toEqual(['call_42', 'Bash_x42']);
  expect(contentOf(entries[2])[0].id).toBe('call_42_dup2');
  expect(contentOf(entries[3])[0].tool_use_id).toBe('call_42_dup2');
  expect(normalizeClaudeJsonlToolIdsText(result.text).changed).toBe(false);
});

describe('normalizeClaudeJsonlToolIdsText', () => {
  it('无 tool_use 的会话原样返回(同引用)', () => {
    const text = [
      userEntry('u1', [{ type: 'text', text: '你好' }]),
      assistantEntry('a1', [{ type: 'text', text: '你好!' }]),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(false);
    expect(result.skipped).toBe(true);
    expect(result.text).toBe(text);
  });

  it('Anthropic 原生 toolu_* id 不受影响(预扫不命中)', () => {
    const text = [
      assistantEntry('a1', [toolUse('toolu_01Jx4AbC')]),
      userEntry('u1', [toolResult('toolu_01Jx4AbC')]),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(false);
    expect(result.skipped).toBe(true);
    expect(result.text).toBe(text);
  });

  it('kimi 铸造 id 无重复时只做铸造空间偏移,配对保持', () => {
    const text = [
      assistantEntry('a1', [{ type: 'thinking', thinking: '想', signature: '' }, toolUse('Bash_210')]),
      userEntry('u1', [toolResult('Bash_210')]),
      assistantEntry('a2', [toolUse('TaskCreate_35', 'TaskCreate')]),
      userEntry('u2', [toolResult('TaskCreate_35')]),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    expect(result.dedupedBlockCount).toBe(0);
    expect(result.offsetBlockCount).toBe(4);
    const entries = parseEntries(result.text);
    const [call1] = contentOf(entries[0]).filter((b) => b.type === 'tool_use');
    const [res1] = contentOf(entries[1]);
    expect(call1.id).toBe('Bash_x210');
    expect(res1.tool_use_id).toBe('Bash_x210');
    expect(contentOf(entries[2])[0].id).toBe('TaskCreate_x35');
    expect(contentOf(entries[3])[0].tool_use_id).toBe('TaskCreate_x35');
  });

  it('幂等: 归一化结果再过一遍零改写', () => {
    const text = [
      assistantEntry('a1', [toolUse('Bash_210')]),
      userEntry('u1', [toolResult('Bash_210')]),
      assistantEntry('a2', [toolUse('Bash_210')]),
      userEntry('u2', [toolResult('Bash_210')]),
    ].join('\n') + '\n';
    const once = normalizeClaudeJsonlToolIdsText(text);
    expect(once.changed).toBe(true);
    const twice = normalizeClaudeJsonlToolIdsText(once.text);
    expect(twice.changed).toBe(false);
    expect(twice.text).toBe(once.text);
  });

  it('重复 id: 第 N 次出现去重为 _dupN,result 位置配对取同一终 id', () => {
    const text = [
      assistantEntry('a1', [toolUse('Bash_210')]),
      userEntry('u1', [toolResult('Bash_210', '第一次结果')]),
      assistantEntry('a2', [{ type: 'text', text: '继续' }, toolUse('Bash_210')]),
      userEntry('u2', [toolResult('Bash_210', '第二次结果')]),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    expect(result.duplicateIdCount).toBe(1);
    expect(result.dedupedBlockCount).toBe(2);

    const entries = parseEntries(result.text);
    expect(contentOf(entries[0])[0].id).toBe('Bash_x210');
    expect(contentOf(entries[1])[0].tool_use_id).toBe('Bash_x210');
    const a2Blocks = contentOf(entries[2]);
    expect(a2Blocks[a2Blocks.length - 1].id).toBe('Bash_210_dup2');
    expect(contentOf(entries[3])[0].tool_use_id).toBe('Bash_210_dup2');
  });

  it('同批 parallel 同 id call: result 按内容顺序配对,不 swap(codex-connector P2)', () => {
    const text = [
      assistantEntry('a1', [toolUse('Bash_5'), toolUse('Bash_5')]),
      userEntry('u1', [toolResult('Bash_5', '第一个结果'), toolResult('Bash_5', '第二个结果')]),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0])[0].id).toBe('Bash_x5');
    expect(contentOf(entries[0])[1].id).toBe('Bash_5_dup2');
    expect(contentOf(entries[1])[0].tool_use_id).toBe('Bash_x5');
    expect(contentOf(entries[1])[1].tool_use_id).toBe('Bash_5_dup2');
  });

  it('并发 subagent 同 minted id: result 按 parent 身份配对,不 swap(P2: Key subagent tool results by parent)', () => {
    const text = [
      assistantEntry('aA', [toolUse('Bash_1')], 'parent-A'),
      assistantEntry('aB', [toolUse('Bash_1')], 'parent-B'),
      userEntry('uA', [toolResult('Bash_1', 'A 的结果')], 'parent-A'),
      userEntry('uB', [toolResult('Bash_1', 'B 的结果')], 'parent-B'),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0])[0].id).toBe('Bash_x1');
    expect(contentOf(entries[1])[0].id).toBe('Bash_1_dup2');
    expect(contentOf(entries[2])[0].tool_use_id).toBe('Bash_x1');
    expect(contentOf(entries[3])[0].tool_use_id).toBe('Bash_1_dup2');
  });

  it('并发 subagent 同重铸 parent id: 同批并行 child 调用,result 按 parent 配对不 swap(P2: Key subagent tool results by parent)', () => {
    const text = [
      assistantEntry('aParent1', [toolUse('Task_1')], 'parent-task'),
      assistantEntry('aParent2', [toolUse('Task_1')], 'parent-task'),
      assistantEntry('aChild', [toolUse('Bash_1'), toolUse('Bash_1')], 'Task_1'),
      userEntry('uA', [toolResult('Bash_1', 'A 的结果')], 'Task_1'),
      userEntry('uB', [toolResult('Bash_1', 'B 的结果')], 'Task_1'),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0])[0].id).toBe('Task_x1');
    expect(contentOf(entries[1])[0].id).toBe('Task_1_dup2');
    expect(contentOf(entries[2]).map((b) => b.id)).toEqual(['Bash_x1', 'Bash_1_dup2']);
    expect(contentOf(entries[3])[0].tool_use_id).toBe('Bash_x1');
    expect(contentOf(entries[4])[0].tool_use_id).toBe('Bash_1_dup2');
  });

  it('同 parent 孤儿 call + 重铸 call: result 配最新 retry,非 stale 孤儿(P1: Keep same-parent orphan retries on the newest call)', () => {
    const text = [
      assistantEntry('aOrphan', [toolUse('Bash_5')], 'parent-X'),
      assistantEntry('aRetry', [toolUse('Bash_5')], 'parent-X'),
      userEntry('u1', [toolResult('Bash_5', '真实结果')], 'parent-X'),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0])[0].id).toBe('Bash_x5');
    expect(contentOf(entries[1])[0].id).toBe('Bash_5_dup2');
    expect(contentOf(entries[2])[0].tool_use_id).toBe('Bash_5_dup2');
  });

  it('位置配对: 孤儿 call + 重铸 call 并存时 result 配给真实执行的那次', () => {
    const text = [
      assistantEntry('a1', [toolUse('Bash_5')]),
      assistantEntry('a2', [toolUse('Bash_5')]),
      userEntry('u1', [toolResult('Bash_5', '真实结果')]),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0])[0].id).toBe('Bash_x5');
    expect(contentOf(entries[1])[0].id).toBe('Bash_5_dup2');
    expect(contentOf(entries[2])[0].tool_use_id).toBe('Bash_5_dup2');
  });

  it('超编 result(无未配对 call)保持原 id 不动,但随铸造空间偏移', () => {
    const text = [
      assistantEntry('a1', [toolUse('Bash_210')]),
      userEntry('u1', [toolResult('Bash_210'), toolResult('Bash_210')]),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    const entries = parseEntries(result.text);
    const results = contentOf(entries[1]);
    expect(results[0].tool_use_id).toBe('Bash_x210');
    expect(results[1].tool_use_id).toBe('Bash_x210');
    expect(result.dedupedBlockCount).toBe(0);
  });

  it('P1-C: 既有 _dup2 产物时,新重复去重顺延到 _dup3', () => {
    const text = [
      assistantEntry('a0', [toolUse('Bash_210_dup2')]),
      userEntry('u0', [toolResult('Bash_210_dup2')]),
      assistantEntry('a1', [toolUse('Bash_210')]),
      userEntry('u1', [toolResult('Bash_210')]),
      assistantEntry('a2', [toolUse('Bash_210')]),
      userEntry('u2', [toolResult('Bash_210')]),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0])[0].id).toBe('Bash_210_dup2');
    expect(contentOf(entries[2])[0].id).toBe('Bash_x210');
    expect(contentOf(entries[4])[0].id).toBe('Bash_210_dup3');
    expect(contentOf(entries[5])[0].tool_use_id).toBe('Bash_210_dup3');
    expect(new Set(allCallIds(result.text)).size).toBe(allCallIds(result.text).length);
  });

  it('P1-B: 既有 _x 偏移产物时,新同号 id 偏移顺延为 _xx', () => {
    const text = [
      assistantEntry('a0', [toolUse('Bash_x210')]),
      userEntry('u0', [toolResult('Bash_x210')]),
      assistantEntry('a1', [toolUse('Bash_210')]),
      userEntry('u1', [toolResult('Bash_210')]),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0])[0].id).toBe('Bash_x210');
    expect(contentOf(entries[2])[0].id).toBe('Bash_xx210');
    expect(contentOf(entries[3])[0].tool_use_id).toBe('Bash_xx210');
    expect(new Set(allCallIds(result.text)).size).toBe(allCallIds(result.text).length);
    expect(normalizeClaudeJsonlToolIdsText(result.text).changed).toBe(false);
  });

  it('MCP 下划线工具名的铸造 id 同样处理(P1-E)', () => {
    const text = [
      assistantEntry('a1', [toolUse('mcp__cindy_memory__call_tool_5', 'mcp__cindy_memory__call_tool')]),
      userEntry('u1', [toolResult('mcp__cindy_memory__call_tool_5')]),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0])[0].id).toBe('mcp__cindy_memory__call_tool_x5');
    expect(contentOf(entries[1])[0].tool_use_id).toBe('mcp__cindy_memory__call_tool_x5');
  });

  it('带连字符的 MCP 工具名(id 含 -)同样处理(codex-connector P1)', () => {
    const text = [
      assistantEntry('a1', [
        toolUse('mcp__feishu-delegate__feishu_read_messages_5', 'mcp__feishu-delegate__feishu_read_messages'),
      ]),
      userEntry('u1', [toolResult('mcp__feishu-delegate__feishu_read_messages_5')]),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0])[0].id).toBe('mcp__feishu-delegate__feishu_read_messages_x5');
    expect(contentOf(entries[1])[0].tool_use_id).toBe('mcp__feishu-delegate__feishu_read_messages_x5');
  });

  it('不触碰非 message 条目与 tool input 里的同名字符串', () => {
    const queueOp = JSON.stringify({
      type: 'queue-operation',
      operation: 'enqueue',
      content: '<tool-use-id>Bash_210</tool-use-id>',
    });
    const withInput = assistantEntry('a1', [
      { type: 'tool_use', id: 'Bash_210', name: 'Bash', input: { command: 'echo Bash_210' } },
    ]);
    const text = [queueOp, withInput, userEntry('u1', [toolResult('Bash_210')])].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    const lines = result.text.trim().split('\n');
    expect(lines[0]).toBe(queueOp);
    const call = contentOf(parseEntries(result.text)[1])[0];
    expect(call.id).toBe('Bash_x210');
    expect((call.input as Record<string, unknown>).command).toBe('echo Bash_210');
  });

  it('subagent 记录顶层 parent_tool_use_id 跟随 tool_use 改名(codex-connector P2)', () => {
    const text = [
      assistantEntry('a1', [toolUse('Bash_210')]),
      userEntry('u1', [toolResult('Bash_210')]),
      JSON.stringify({
        type: 'stream_event',
        uuid: 'stream-1',
        parent_tool_use_id: 'Bash_210',
        event: { type: 'message_start', message: { model: 'kimi-k3', usage: {} } },
      }),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0])[0].id).toBe('Bash_x210');
    expect((entries[2] as Record<string, unknown>).parent_tool_use_id).toBe('Bash_x210');
  });

  it('同 id 重铸多次时 subagent 顶层字段按**行作用域**配对(codex-connector P2)', () => {
    const text = [
      assistantEntry('a1', [toolUse('Bash_210')]),
      JSON.stringify({
        type: 'stream_event',
        uuid: 'stream-1',
        parent_tool_use_id: 'Bash_210',
        tool_use_id: 'Bash_210',
        event: { type: 'message_start', message: { model: 'kimi-k3', usage: {} } },
      }),
      userEntry('u1', [toolResult('Bash_210')]),
      assistantEntry('a2', [toolUse('Bash_210')]),
      JSON.stringify({
        type: 'stream_event',
        uuid: 'stream-2',
        parent_tool_use_id: 'Bash_210',
        tool_use_id: 'Bash_210',
        event: { type: 'message_start', message: { model: 'kimi-k3', usage: {} } },
      }),
      userEntry('u2', [toolResult('Bash_210')]),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0])[0].id).toBe('Bash_x210');
    expect(contentOf(entries[3])[0].id).toBe('Bash_210_dup2');
    expect((entries[1] as Record<string, unknown>).parent_tool_use_id).toBe('Bash_x210');
    expect((entries[1] as Record<string, unknown>).tool_use_id).toBe('Bash_x210');
    expect((entries[4] as Record<string, unknown>).parent_tool_use_id).toBe('Bash_210_dup2');
    expect((entries[4] as Record<string, unknown>).tool_use_id).toBe('Bash_210_dup2');
  });

  it('tool_use_summary 顶层 preceding_tool_use_ids 数组跟随改名(codex-connector P2)', () => {
    const text = [
      assistantEntry('a1', [toolUse('Bash_210')]),
      userEntry('u1', [toolResult('Bash_210')]),
      JSON.stringify({
        type: 'tool_use_summary',
        summary: 'ran a command',
        preceding_tool_use_ids: ['Bash_210'],
      }),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0])[0].id).toBe('Bash_x210');
    expect((entries[2] as Record<string, unknown>).preceding_tool_use_ids).toEqual(['Bash_x210']);
  });

  it('preceding_tool_use_ids 数组重复 id 独立消费 occurrence, 不缓存复用(P2: Resolve repeated summary IDs independently)', () => {
    const text = [
      assistantEntry('a1', [toolUse('Bash_5'), toolUse('Bash_5')]),
      userEntry('u1', [toolResult('Bash_5'), toolResult('Bash_5')]),
      JSON.stringify({
        type: 'tool_use_summary',
        summary: 'ran commands',
        preceding_tool_use_ids: ['Bash_5', 'Bash_5'],
      }),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0]).map((b) => b.id)).toEqual(['Bash_x5', 'Bash_5_dup2']);
    expect((entries[2] as Record<string, unknown>).preceding_tool_use_ids).toEqual(['Bash_x5', 'Bash_5_dup2']);
  });

  it('child/task 记录先消费 occPtr 后, summary 数组仍按调用顺序(P2: Keep summary occurrence cursors independent)', () => {
    const text = [
      assistantEntry('a1', [toolUse('Task_1'), toolUse('Task_1')]),
      JSON.stringify({
        type: 'task_progress',
        subtype: 'task_progress',
        task_id: 'task-1',
        tool_use_id: 'Task_1',
        status: 'running',
      }),
      JSON.stringify({
        type: 'tool_use_summary',
        summary: 'ran tasks',
        preceding_tool_use_ids: ['Task_1', 'Task_1'],
      }),
      userEntry('u1', [toolResult('Task_1'), toolResult('Task_1')]),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0]).map((b) => b.id)).toEqual(['Task_x1', 'Task_1_dup2']);
    expect((entries[1] as Record<string, unknown>).tool_use_id).toBe('Task_x1');
    expect((entries[2] as Record<string, unknown>).preceding_tool_use_ids).toEqual(['Task_x1', 'Task_1_dup2']);
  });

  it('单 item summary 指向实际产生 summary 的调用(该行之前最近的)(P2: Map summary IDs from the summary row)', () => {
    const text = [
      assistantEntry('a1', [toolUse('Bash_5'), toolUse('Bash_5')]),
      userEntry('u1', [toolResult('Bash_5'), toolResult('Bash_5')]),
      JSON.stringify({
        type: 'tool_use_summary',
        summary: 'ran the second command',
        preceding_tool_use_ids: ['Bash_5'],
      }),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0]).map((b) => b.id)).toEqual(['Bash_x5', 'Bash_5_dup2']);
    expect((entries[2] as Record<string, unknown>).preceding_tool_use_ids).toEqual(['Bash_5_dup2']);
  });

  it('同一 assistant 行内同 id 并行调用: 子记录按内容顺序 FIFO 各挂各次(codex-connector P2)', () => {
    const text = [
      assistantEntry('a1', [toolUse('Bash_210'), toolUse('Bash_210')]),
      JSON.stringify({
        type: 'stream_event',
        uuid: 'stream-1',
        parent_tool_use_id: 'Bash_210',
        event: { type: 'message_start', message: { model: 'kimi-k3', usage: {} } },
      }),
      JSON.stringify({
        type: 'stream_event',
        uuid: 'stream-2',
        parent_tool_use_id: 'Bash_210',
        event: { type: 'message_start', message: { model: 'kimi-k3', usage: {} } },
      }),
      userEntry('u1', [toolResult('Bash_210'), toolResult('Bash_210')]),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const entries = parseEntries(result.text);
    const callIds = contentOf(entries[0]).map((b) => b.id);
    expect(callIds[0]).toBe('Bash_x210');
    expect(callIds[1]).toBe('Bash_210_dup2');
    expect((entries[1] as Record<string, unknown>).parent_tool_use_id).toBe('Bash_x210');
    expect((entries[2] as Record<string, unknown>).parent_tool_use_id).toBe('Bash_210_dup2');
  });

  it('同一 child(共享 uuid)的多条 stream_event 复用同一终 id, 不拆散到多卡片(codex-connector P2)', () => {
    const childEvent = (uuid: string): string =>
      JSON.stringify({
        type: 'stream_event',
        uuid,
        parent_tool_use_id: 'Bash_210',
        event: { type: 'message_start', message: { model: 'kimi-k3', usage: {} } },
      });
    const text = [
      assistantEntry('a1', [toolUse('Bash_210'), toolUse('Bash_210')]),
      childEvent('stream-child-1'),
      childEvent('stream-child-1'),
      childEvent('stream-child-1'),
      childEvent('stream-child-2'),
      userEntry('u1', [toolResult('Bash_210'), toolResult('Bash_210')]),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0]).map((b) => b.id)).toEqual(['Bash_x210', 'Bash_210_dup2']);
    expect((entries[1] as Record<string, unknown>).parent_tool_use_id).toBe('Bash_x210');
    expect((entries[2] as Record<string, unknown>).parent_tool_use_id).toBe('Bash_x210');
    expect((entries[3] as Record<string, unknown>).parent_tool_use_id).toBe('Bash_x210');
    expect((entries[4] as Record<string, unknown>).parent_tool_use_id).toBe('Bash_210_dup2');
  });

  it('stream_event 的 event.content_block.id 跟随归一化改名(P2: Rewrite stream-event tool IDs too)', () => {
    const text = [
      assistantEntry('a1', [toolUse('Bash_210')]),
      JSON.stringify({
        type: 'stream_event',
        uuid: 'stream-1',
        parent_tool_use_id: 'Bash_210',
        event: {
          type: 'content_block_start',
          content_block: { type: 'tool_use', id: 'Bash_210', name: 'Bash', input: {} },
        },
      }),
      userEntry('u1', [toolResult('Bash_210')]),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0])[0].id).toBe('Bash_x210');
    const evt = (entries[1] as Record<string, unknown>).event as Record<string, unknown>;
    expect((evt.content_block as Record<string, unknown>).id).toBe('Bash_x210');
  });

  it('stream_event 先于 assistant 行到达时 content_block.id 前瞻匹配(P2: Handle stream events before assistant rows)', () => {
    const text = [
      JSON.stringify({
        type: 'stream_event',
        uuid: 'stream-1',
        parent_tool_use_id: 'Bash_210',
        event: {
          type: 'content_block_start',
          content_block: { type: 'tool_use', id: 'Bash_210', name: 'Bash', input: {} },
        },
      }),
      assistantEntry('a1', [toolUse('Bash_210')]),
      userEntry('u1', [toolResult('Bash_210')]),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const entries = parseEntries(result.text);
    const evt = (entries[0] as Record<string, unknown>).event as Record<string, unknown>;
    expect((evt.content_block as Record<string, unknown>).id).toBe('Bash_x210');
    expect((entries[0] as Record<string, unknown>).parent_tool_use_id).toBe('Bash_x210');
    expect(contentOf(entries[1])[0].id).toBe('Bash_x210');
  });

  it('两个重复 content_block_start 先于 assistant 时前瞻 FIFO 各匹配各次(P2: Map pre-assistant stream starts by occurrence)', () => {
    const startEvent = (id: string): string =>
      JSON.stringify({
        type: 'stream_event',
        uuid: `stream-${id}`,
        event: {
          type: 'content_block_start',
          content_block: { type: 'tool_use', id: 'Bash_5', name: 'Bash', input: {} },
        },
      });
    const text = [
      startEvent('s1'),
      startEvent('s2'),
      assistantEntry('a1', [toolUse('Bash_5'), toolUse('Bash_5')]),
      userEntry('u1', [toolResult('Bash_5'), toolResult('Bash_5')]),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const entries = parseEntries(result.text);
    const evt1 = (entries[0] as Record<string, unknown>).event as Record<string, unknown>;
    const evt2 = (entries[1] as Record<string, unknown>).event as Record<string, unknown>;
    expect((evt1.content_block as Record<string, unknown>).id).toBe('Bash_x5');
    expect((evt2.content_block as Record<string, unknown>).id).toBe('Bash_5_dup2');
    expect(contentOf(entries[2]).map((b) => b.id)).toEqual(['Bash_x5', 'Bash_5_dup2']);
  });

  it('content_block_start 在 assistant 之后时 fallback 按内容顺序消费(P2: Consume post-assistant stream starts by occurrence)', () => {
    const startEvent = (uuid: string): string =>
      JSON.stringify({
        type: 'stream_event',
        uuid,
        event: {
          type: 'content_block_start',
          content_block: { type: 'tool_use', id: 'Bash_5', name: 'Bash', input: {} },
        },
      });
    const text = [
      assistantEntry('a1', [toolUse('Bash_5'), toolUse('Bash_5')]),
      userEntry('u1', [toolResult('Bash_5'), toolResult('Bash_5')]),
      startEvent('stream-1'),
      startEvent('stream-2'),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const entries = parseEntries(result.text);
    const evt1 = (entries[2] as Record<string, unknown>).event as Record<string, unknown>;
    const evt2 = (entries[3] as Record<string, unknown>).event as Record<string, unknown>;
    expect((evt1.content_block as Record<string, unknown>).id).toBe('Bash_x5');
    expect((evt2.content_block as Record<string, unknown>).id).toBe('Bash_5_dup2');
    expect(contentOf(entries[0]).map((b) => b.id)).toEqual(['Bash_x5', 'Bash_5_dup2']);
  });

  it('task 记录(task_started/progress/notification)按 task_id 复用同一终 id, 不拆散到多卡片(P2: Reuse task_id)', () => {
    const taskRow = (taskId: string, subtype: string, status = 'running'): string =>
      JSON.stringify({
        type: 'task_progress',
        subtype,
        task_id: taskId,
        tool_use_id: 'Bash_210',
        status,
      });
    const text = [
      assistantEntry('a1', [toolUse('Bash_210'), toolUse('Bash_210')]),
      taskRow('task-1', 'task_started'),
      taskRow('task-1', 'task_progress'),
      taskRow('task-1', 'task_notification', 'completed'),
      taskRow('task-2', 'task_started'),
      taskRow('task-2', 'task_notification', 'completed'),
      userEntry('u1', [toolResult('Bash_210'), toolResult('Bash_210')]),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0]).map((b) => b.id)).toEqual(['Bash_x210', 'Bash_210_dup2']);
    expect((entries[1] as Record<string, unknown>).tool_use_id).toBe('Bash_x210');
    expect((entries[2] as Record<string, unknown>).tool_use_id).toBe('Bash_x210');
    expect((entries[3] as Record<string, unknown>).tool_use_id).toBe('Bash_x210');
    expect((entries[4] as Record<string, unknown>).tool_use_id).toBe('Bash_210_dup2');
    expect((entries[5] as Record<string, unknown>).tool_use_id).toBe('Bash_210_dup2');
  });

  it('task 记录同时带 task_id + uuid 时优先 task_id 复用(P2: Prefer task IDs before per-row UUIDs)', () => {
    const taskRow = (taskId: string, uuid: string): string =>
      JSON.stringify({
        type: 'task_progress',
        subtype: 'task_progress',
        task_id: taskId,
        uuid,
        tool_use_id: 'Bash_5',
        status: 'running',
      });
    const text = [
      assistantEntry('a1', [toolUse('Bash_5'), toolUse('Bash_5')]),
      taskRow('task-1', 'row-uuid-1'),
      taskRow('task-1', 'row-uuid-2'),
      taskRow('task-2', 'row-uuid-3'),
      userEntry('u1', [toolResult('Bash_5'), toolResult('Bash_5')]),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0]).map((b) => b.id)).toEqual(['Bash_x5', 'Bash_5_dup2']);
    expect((entries[1] as Record<string, unknown>).tool_use_id).toBe('Bash_x5');
    expect((entries[2] as Record<string, unknown>).tool_use_id).toBe('Bash_x5');
    expect((entries[3] as Record<string, unknown>).tool_use_id).toBe('Bash_5_dup2');
  });

  it('content_block.id 独立解析, 不复用父的 entryRef 映射(P1: Resolve nested stream IDs independently)', () => {
    const text = [
      JSON.stringify({
        type: 'stream_event',
        uuid: 'child-stream',
        parent_tool_use_id: 'Task_1',
        event: {
          type: 'content_block_start',
          content_block: { type: 'tool_use', id: 'Task_1', name: 'Task', input: {} },
        },
      }),
      assistantEntry('a1', [toolUse('Task_1')]),
      userEntry('u1', [toolResult('Task_1')]),
      assistantEntry('a2', [toolUse('Task_1')]),
      userEntry('u2', [toolResult('Task_1')]),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[1]).map((b) => b.id)).toEqual(['Task_x1']);
    expect(contentOf(entries[3]).map((b) => b.id)).toEqual(['Task_1_dup2']);
    expect((entries[0] as Record<string, unknown>).parent_tool_use_id).toBe('Task_x1');
    const evt = (entries[0] as Record<string, unknown>).event as Record<string, unknown>;
    const contentBlock = evt.content_block as Record<string, unknown>;
    expect(contentBlock.id).toBe('Task_1_dup2');
  });

  it('child content_block_start 在 assistant 后且父同 id 时匹配子 occurrence(P1: Map post-assistant stream starts to the child occurrence)', () => {
    const text = [
      assistantEntry('aParent', [toolUse('Task_1')]),
      userEntry('uParent', [toolResult('Task_1')]),
      assistantEntry('aChild', [toolUse('Task_1')]),
      JSON.stringify({
        type: 'stream_event',
        uuid: 'child-stream',
        parent_tool_use_id: 'Task_1',
        event: {
          type: 'content_block_start',
          content_block: { type: 'tool_use', id: 'Task_1', name: 'Task', input: {} },
        },
      }),
      userEntry('uChild', [toolResult('Task_1')]),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0])[0].id).toBe('Task_x1');
    expect(contentOf(entries[2])[0].id).toBe('Task_1_dup2');
    const evt = (entries[3] as Record<string, unknown>).event as Record<string, unknown>;
    expect((evt.content_block as Record<string, unknown>).id).toBe('Task_1_dup2');
  });

  it('重铸后新调用的 content_block_start 前瞻匹配新调用, 不后顾命中旧调用(P2: Map pre-assistant duplicate stream IDs forward)', () => {
    const text = [
      assistantEntry('a1', [toolUse('Bash_5')]),
      userEntry('u1', [toolResult('Bash_5')]),
      JSON.stringify({
        type: 'stream_event',
        uuid: 'stream-1',
        event: {
          type: 'content_block_start',
          content_block: { type: 'tool_use', id: 'Bash_5', name: 'Bash', input: {} },
        },
      }),
      assistantEntry('a2', [toolUse('Bash_5')]),
      userEntry('u2', [toolResult('Bash_5')]),
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0])[0].id).toBe('Bash_x5');
    expect(contentOf(entries[3])[0].id).toBe('Bash_5_dup2');
    const evt = (entries[2] as Record<string, unknown>).event as Record<string, unknown>;
    expect((evt.content_block as Record<string, unknown>).id).toBe('Bash_5_dup2');
  });

  it('未改动行保持原始字节(不重新序列化)', () => {
    const unchangedLine = userEntry('u1', [{ type: 'text', text: '含  unicode 与  空格' }]);
    const changedLine = assistantEntry('a1', [toolUse('Bash_210')]);
    const text = [unchangedLine, changedLine].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.text.trim().split('\n')[0]).toBe(unchangedLine);
  });

  it('尾部畸形残行原样保留并继续归一化(CLI 崩溃截断常态)', () => {
    const malformedTail = '{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"Bas';
    const text = [
      assistantEntry('a1', [toolUse('Bash_210')]),
      userEntry('u1', [toolResult('Bash_210')]),
      malformedTail,
    ].join('\n') + '\n';
    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    expect(result.keptMalformedTailLine).toBe(true);
    const lines = result.text.trim().split('\n');
    expect(lines[2]).toBe(malformedTail);
    const firstEntry = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(contentOf(firstEntry)[0].id).toBe('Bash_x210');
  });

  it('中间行畸形仍抛错(调用方 best-effort 兜底)', () => {
    const text = [
      '{"type":"assistant",broken',
      assistantEntry('a1', [toolUse('Bash_210')]),
    ].join('\n') + '\n';
    expect(() => normalizeClaudeJsonlToolIdsText(text)).toThrow(/JSONL parse error at line 1/);
  });

  it('空文件 / 无尾换行都能处理', () => {
    expect(normalizeClaudeJsonlToolIdsText('').changed).toBe(false);
    const noNewline = assistantEntry('a1', [toolUse('Bash_210')]);
    const result = normalizeClaudeJsonlToolIdsText(noNewline);
    expect(result.changed).toBe(true);
    expect(result.text.endsWith('\n')).toBe(false);
  });

  it('压缩边界后的同来源结果副本复用原调用映射, 不回退到首次调用', () => {
    const compactBoundary = JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'cb-1',
      logicalParentUuid: 'u2',
      compactMetadata: { trigger: 'auto', postTokens: 12000 },
    });
    const text = [
      assistantEntry('a1', [toolUse('Edit_7', 'Edit')]),
      userEntry('u1', [toolResult('Edit_7', 'first result')], 'a1', 'a1'),
      assistantEntry('a2', [toolUse('Edit_7', 'Edit')], 'u1'),
      userEntry('u2', [toolResult('Edit_7', 'second result')], 'a2', 'a2'),
      compactBoundary,
      userEntry('u2', [toolResult('Edit_7', 'second result')], 'a2', 'a2'),
      userEntry('u2-copy', [toolResult('Edit_7', 'second result copy')], 'a2', 'a2'),
    ].join('\n') + '\n';

    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const rawLines = result.text.trim().split('\n');
    expect(rawLines[4]).toBe(compactBoundary);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0])[0].id).toBe('Edit_x7');
    expect(contentOf(entries[1])[0].tool_use_id).toBe('Edit_x7');
    expect(contentOf(entries[2])[0].id).toBe('Edit_7_dup2');
    expect(contentOf(entries[3])[0].tool_use_id).toBe('Edit_7_dup2');
    expect(contentOf(entries[5])[0].tool_use_id).toBe('Edit_7_dup2');
    expect(contentOf(entries[6])[0].tool_use_id).toBe('Edit_7_dup2');

    const secondPass = normalizeClaudeJsonlToolIdsText(result.text);
    expect(secondPass.changed).toBe(false);
    expect(secondPass.skipped).toBe(true);
    expect(secondPass.text).toBe(result.text);
  });

  it('同父两个重铸调用按调用顺序返回带 sourceToolAssistantUUID 的结果时不互换', () => {
    const text = [
      assistantEntry('a1', [toolUse('Edit_7', 'Edit')], 'parent-1'),
      assistantEntry('a2', [toolUse('Edit_7', 'Edit')], 'parent-1'),
      userEntry('u1', [toolResult('Edit_7', 'from a1')], 'parent-1', 'a1'),
      userEntry('u2', [toolResult('Edit_7', 'from a2')], 'parent-1', 'a2'),
    ].join('\n') + '\n';

    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0])[0].id).toBe('Edit_x7');
    expect(contentOf(entries[1])[0].id).toBe('Edit_7_dup2');
    expect(contentOf(entries[2])[0].tool_use_id).toBe('Edit_x7');
    expect(contentOf(entries[3])[0].tool_use_id).toBe('Edit_7_dup2');

    const secondPass = normalizeClaudeJsonlToolIdsText(result.text);
    expect(secondPass.changed).toBe(false);
    expect(secondPass.skipped).toBe(true);
  });

  it('同一 assistant 并行同 id 调用的结果副本按 uuid 精确复用且不窃取兄弟 open call', () => {
    const compactBoundary = JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'cb-2',
    });
    const text = [
      assistantEntry('a1', [toolUse('Edit_7', 'Edit'), toolUse('Edit_7', 'Edit')]),
      userEntry('u1a', [toolResult('Edit_7', 'first parallel')], 'a1', 'a1'),
      userEntry('u1a', [toolResult('Edit_7', 'first parallel replay')], 'a1', 'a1'),
      userEntry('u1b', [toolResult('Edit_7', 'second parallel')], 'u1a', 'a1'),
      compactBoundary,
      userEntry('u1b', [toolResult('Edit_7', 'second parallel after compact')], 'u1a', 'a1'),
      userEntry('u1-both-copy', [toolResult('Edit_7', 'c1'), toolResult('Edit_7', 'c2')], 'cb-2', 'a1'),
    ].join('\n') + '\n';

    const result = normalizeClaudeJsonlToolIdsText(text);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0]).map((b) => b.id)).toEqual(['Edit_x7', 'Edit_7_dup2']);
    expect(contentOf(entries[1])[0].tool_use_id).toBe('Edit_x7');
    expect(contentOf(entries[2])[0].tool_use_id).toBe('Edit_x7');
    expect(contentOf(entries[3])[0].tool_use_id).toBe('Edit_7_dup2');
    expect(contentOf(entries[5])[0].tool_use_id).toBe('Edit_7_dup2');
    expect(contentOf(entries[6]).map((b) => b.tool_use_id)).toEqual(['Edit_x7', 'Edit_7_dup2']);
  });

  it('并行同 id 调用的第二个结果副本换新 uuid 后仍映射到第二个调用', () => {
    const compactBoundary = JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'cb-parallel-copy',
    });
    const text = [
      assistantEntry('a1', [toolUse('Edit_7', 'Edit'), toolUse('Edit_7', 'Edit')]),
      userEntry('u1a', [toolResult('Edit_7', 'first parallel')], 'a1', 'a1'),
      userEntry('u1b', [toolResult('Edit_7', 'second parallel')], 'a1', 'a1'),
      compactBoundary,
      userEntry('u1b-copy', [toolResult('Edit_7', 'second parallel')], 'cb-parallel-copy', 'a1'),
    ].join('\n') + '\n';

    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0]).map((b) => b.id)).toEqual(['Edit_x7', 'Edit_7_dup2']);
    expect(contentOf(entries[1])[0].tool_use_id).toBe('Edit_x7');
    expect(contentOf(entries[2])[0].tool_use_id).toBe('Edit_7_dup2');
    expect(contentOf(entries[4])[0].tool_use_id).toBe('Edit_7_dup2');

    const secondPass = normalizeClaudeJsonlToolIdsText(result.text);
    expect(secondPass.changed).toBe(false);
    expect(secondPass.skipped).toBe(true);
    expect(secondPass.text).toBe(result.text);
  });

  it('并行同 id 调用同内容结果分两行时仍按未配对调用顺序配对', () => {
    const text = [
      assistantEntry('a1', [toolUse('Edit_7', 'Edit'), toolUse('Edit_7', 'Edit')]),
      userEntry('u1a', [toolResult('Edit_7', 'ok')], 'a1', 'a1'),
      userEntry('u1b', [toolResult('Edit_7', 'ok')], 'a1', 'a1'),
    ].join('\n') + '\n';

    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0]).map((b) => b.id)).toEqual(['Edit_x7', 'Edit_7_dup2']);
    expect(contentOf(entries[1])[0].tool_use_id).toBe('Edit_x7');
    expect(contentOf(entries[2])[0].tool_use_id).toBe('Edit_7_dup2');

    const secondPass = normalizeClaudeJsonlToolIdsText(result.text);
    expect(secondPass.changed).toBe(false);
    expect(secondPass.skipped).toBe(true);
    expect(secondPass.text).toBe(result.text);
  });

  it.each([undefined, 'unknown'])('调用已全部配对且重放来源为 %s 时，新 uuid 副本沿用重放的首个调用', (source) => {
    const text = [
      assistantEntry('a1', [toolUse('Edit_7', 'Edit'), toolUse('Edit_7', 'Edit')]),
      userEntry('u1', [toolResult('Edit_7', 'A')], 'a1', 'a1'),
      userEntry('u2', [toolResult('Edit_7', 'B')], 'a1', 'a1'),
      userEntry('u1', [toolResult('Edit_7', 'B')], 'a1', source),
      userEntry('u1-copy', [toolResult('Edit_7', 'B')], 'a1', 'a1'),
    ].join('\n') + '\n';

    const result = normalizeClaudeJsonlToolIdsText(text);
    const entries = parseEntries(result.text);
    expect(entries.slice(1).map((entry) => contentOf(entry)[0].tool_use_id)).toEqual([
      'Edit_x7', 'Edit_7_dup2', 'Edit_x7', 'Edit_x7',
    ]);
    expect(normalizeClaudeJsonlToolIdsText(result.text).changed).toBe(false);
  });

  it.each([undefined, 'unknown'])('首个结果来源为 %s 时，同内容的新 uuid 副本仍优先匹配首个调用', (source) => {
    const text = [
      assistantEntry('a1', [toolUse('Edit_7', 'Edit'), toolUse('Edit_7', 'Edit')]),
      userEntry('u1', [toolResult('Edit_7', 'ok')], 'a1', source),
      userEntry('u2', [toolResult('Edit_7', 'ok')], 'a1', 'a1'),
      userEntry('u1-copy', [toolResult('Edit_7', 'ok')], 'a1', 'a1'),
    ].join('\n') + '\n';

    const entries = parseEntries(normalizeClaudeJsonlToolIdsText(text).text);
    expect(entries.slice(1).map((entry) => contentOf(entry)[0].tool_use_id)).toEqual([
      'Edit_x7', 'Edit_7_dup2', 'Edit_x7',
    ]);
  });

  it('同 uuid 重放改写内容后，其新 uuid 副本仍映射到重放所属调用', () => {
    const compactBoundary = JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'cb-replay-signature',
    });
    const text = [
      assistantEntry('a1', [toolUse('Edit_7', 'Edit'), toolUse('Edit_7', 'Edit')]),
      userEntry('u1a', [toolResult('Edit_7', 'A')], 'a1', 'a1'),
      userEntry('u1b', [toolResult('Edit_7', 'B')], 'a1', 'a1'),
      userEntry('u1a', [toolResult('Edit_7', 'B')], 'a1', 'a1'),
      userEntry('u1b', [toolResult('Edit_7', 'C')], 'a1', 'a1'),
      compactBoundary,
      userEntry('u1a-copy', [toolResult('Edit_7', 'B')], 'cb-replay-signature', 'a1'),
      userEntry('u1b-copy', [toolResult('Edit_7', 'C')], 'cb-replay-signature', 'a1'),
    ].join('\n') + '\n';

    const result = normalizeClaudeJsonlToolIdsText(text);
    expect(result.changed).toBe(true);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0]).map((b) => b.id)).toEqual(['Edit_x7', 'Edit_7_dup2']);
    expect(contentOf(entries[1])[0].tool_use_id).toBe('Edit_x7');
    expect(contentOf(entries[2])[0].tool_use_id).toBe('Edit_7_dup2');
    expect(contentOf(entries[3])[0].tool_use_id).toBe('Edit_x7');
    expect(contentOf(entries[4])[0].tool_use_id).toBe('Edit_7_dup2');
    expect(contentOf(entries[6])[0].tool_use_id).toBe('Edit_x7');
    expect(contentOf(entries[7])[0].tool_use_id).toBe('Edit_7_dup2');

    const secondPass = normalizeClaudeJsonlToolIdsText(result.text);
    expect(secondPass.changed).toBe(false);
    expect(secondPass.skipped).toBe(true);
    expect(secondPass.text).toBe(result.text);
  });

  it('已消费调用的迟到结果副本不窃取后续未配对调用的 open call', () => {
    const text = [
      assistantEntry('a1', [toolUse('Edit_7', 'Edit')]),
      userEntry('u1', [toolResult('Edit_7', 'r1')], 'a1', 'a1'),
      assistantEntry('a2', [toolUse('Edit_7', 'Edit')], 'u1'),
      userEntry('u1-late-copy', [toolResult('Edit_7', 'r1 copy')], 'a1', 'a1'),
      userEntry('u2', [toolResult('Edit_7', 'r2')], 'a2', 'a2'),
    ].join('\n') + '\n';

    const result = normalizeClaudeJsonlToolIdsText(text);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0])[0].id).toBe('Edit_x7');
    expect(contentOf(entries[1])[0].tool_use_id).toBe('Edit_x7');
    expect(contentOf(entries[2])[0].id).toBe('Edit_7_dup2');
    expect(contentOf(entries[3])[0].tool_use_id).toBe('Edit_x7');
    expect(contentOf(entries[4])[0].tool_use_id).toBe('Edit_7_dup2');
  });

  it('完整复制一对 assistant+user 到压缩边界后各自保持配对且不撞旧 id', () => {
    const compactBoundary = JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'cb-3',
    });
    const text = [
      assistantEntry('a1', [toolUse('Edit_7', 'Edit')]),
      userEntry('u1', [toolResult('Edit_7', 'r1')], 'a1', 'a1'),
      assistantEntry('a2', [toolUse('Edit_7', 'Edit')], 'u1'),
      userEntry('u2', [toolResult('Edit_7', 'r2')], 'a2', 'a2'),
      compactBoundary,
      assistantEntry('a2', [toolUse('Edit_7', 'Edit')], 'cb-3'),
      userEntry('u2', [toolResult('Edit_7', 'r2')], 'a2', 'a2'),
      userEntry('u2', [toolResult('Edit_7', 'r2 extra copy')], 'a2', 'a2'),
    ].join('\n') + '\n';

    const result = normalizeClaudeJsonlToolIdsText(text);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0])[0].id).toBe('Edit_x7');
    expect(contentOf(entries[1])[0].tool_use_id).toBe('Edit_x7');
    expect(contentOf(entries[2])[0].id).toBe('Edit_7_dup2');
    expect(contentOf(entries[3])[0].tool_use_id).toBe('Edit_7_dup2');
    expect(contentOf(entries[5])[0].id).toBe('Edit_7_dup3');
    expect(contentOf(entries[6])[0].tool_use_id).toBe('Edit_7_dup3');
    expect(contentOf(entries[7])[0].tool_use_id).toBe('Edit_7_dup3');
    expect(new Set(allCallIds(result.text)).size).toBe(3);
  });

  it('未命中的 sourceToolAssistantUUID 回退到既有位置与父作用域配对', () => {
    const text = [
      assistantEntry('a-remapped-1', [toolUse('Edit_7', 'Edit')], 'parent-fork'),
      assistantEntry('a-remapped-2', [toolUse('Edit_7', 'Edit')], 'parent-fork'),
      userEntry('u-fork', [toolResult('Edit_7', 'latest retry')], 'parent-fork', 'missing-old-uuid'),
    ].join('\n') + '\n';

    const result = normalizeClaudeJsonlToolIdsText(text);
    const entries = parseEntries(result.text);
    expect(contentOf(entries[0])[0].id).toBe('Edit_x7');
    expect(contentOf(entries[1])[0].id).toBe('Edit_7_dup2');
    expect(contentOf(entries[2])[0].tool_use_id).toBe('Edit_7_dup2');
  });
});

describe('normalizeClaudeSessionJsonlToolIds', () => {
  let tmpDir: string | undefined;

  afterEach(async () => {
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  it('有改动时先备份再原子重写; 无改动不动文件', async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'jsonl-normalize-'));
    const filePath = path.join(tmpDir, 'session.jsonl');
    const original = [
      assistantEntry('a1', [toolUse('Bash_210')]),
      userEntry('u1', [toolResult('Bash_210')]),
      assistantEntry('a2', [toolUse('Bash_210')]),
      userEntry('u2', [toolResult('Bash_210')]),
    ].join('\n') + '\n';
    await writeFile(filePath, original, 'utf8');

    const result = await normalizeClaudeSessionJsonlToolIds(filePath);
    expect(result.changed).toBe(true);
    expect(result.backupPath).toBeDefined();
    expect(await readFile(result.backupPath!, 'utf8')).toBe(original);
    const rewritten = await readFile(filePath, 'utf8');
    expect(rewritten).toContain('Bash_x210');
    expect(rewritten).toContain('Bash_210_dup2');
    expect((await readdir(tmpDir)).filter((f) => f.endsWith('.tmp'))).toHaveLength(0);

    const again = await normalizeClaudeSessionJsonlToolIds(filePath);
    expect(again.changed).toBe(false);
    expect(again.backupPath).toBeUndefined();
    const backups = (await readdir(tmpDir)).filter((f) => f.includes('.bak.'));
    expect(backups).toHaveLength(1);
  });

  it('纯 Anthropic 会话: 预扫跳过, 不读写文件内容', async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'jsonl-normalize-'));
    const filePath = path.join(tmpDir, 'session.jsonl');
    const original = [
      assistantEntry('a1', [toolUse('toolu_01Jx4AbC')]),
      userEntry('u1', [toolResult('toolu_01Jx4AbC')]),
    ].join('\n') + '\n';
    await writeFile(filePath, original, 'utf8');
    const result = await normalizeClaudeSessionJsonlToolIds(filePath);
    expect(result.changed).toBe(false);
    expect(result.skipped).toBe(true);
    expect(await readFile(filePath, 'utf8')).toBe(original);
    expect((await readdir(tmpDir)).filter((f) => f.includes('.bak.'))).toHaveLength(0);
  });

  it('reuses the complete backup after an interrupted replacement, including a legacy backup', async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'jsonl-normalize-'));
    const file = path.join(tmpDir, 'session.jsonl');
    const original = assistantEntry('a1', [toolUse('Bash_210')]) + '\n';
    const other = original.replace('210', '211');
    const legacy = file + '.bak.20261207-091011123-1';
    const different = file + '.bak.20261207-091012123';
    await writeFile(file, original, { mode: 0o600 });
    await writeFile(legacy, original, { mode: 0o600 });
    await writeFile(different, other, { mode: 0o600 });
    const fs = (await import('node:fs')).promises;
    const failReplace = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('interrupted'));
    try {
      await expect(normalizeClaudeSessionJsonlToolIds(file)).rejects.toThrow('interrupted');
      expect(await readFile(file, 'utf8')).toBe(original);
    } finally {
      failReplace.mockRestore();
    }
    const restored = await normalizeClaudeSessionJsonlToolIds(file);
    expect(restored).toMatchObject({ changed: true, backupPath: legacy });
    expect(await readFile(legacy, 'utf8')).toBe(original);
    expect(await readFile(different, 'utf8')).toBe(other);
    expect((await readdir(tmpDir)).sort()).toEqual([file, legacy, different].map(p => path.basename(p)).sort());
  });

  it('concurrent retries keep one complete backup per distinct source version', async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'jsonl-normalize-'));
    const file = path.join(tmpDir, 'session.jsonl');
    const original = assistantEntry('a1', [toolUse('Bash_210')]) + '\n';
    await writeFile(file, original, { mode: 0o600 });
    const [first, second] = await Promise.all([
      normalizeClaudeSessionJsonlToolIds(file), normalizeClaudeSessionJsonlToolIds(file),
    ]);
    expect(first.backupPath).toBeDefined();
    expect(second.backupPath).toBe(first.backupPath);
    expect(await readFile(first.backupPath!, 'utf8')).toBe(original);
    const other = original.replace('210', '211');
    await writeFile(file, other);
    const next = await normalizeClaudeSessionJsonlToolIds(file);
    expect(await readFile(next.backupPath!, 'utf8')).toBe(other);
    expect(await readFile(first.backupPath!, 'utf8')).toBe(original);
    expect(await readdir(tmpDir)).toHaveLength(3);
  });

  it('长文件名仍可在原时间戳备份的路径预算内备份和发布', async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'jsonl-long-'));
    const filePath = path.join(tmpDir, 'a'.repeat(203) + '.jsonl');
    const original = assistantEntry('a1', [toolUse('Bash_210')]);
    await writeFile(filePath, original);
    const limit = filePath.length + '.bak.20261207-101500000'.length;
    const fs = (await import('node:fs')).promises;
    const rename = vi.spyOn(fs, 'rename');
    try {
      const result = await normalizeClaudeSessionJsonlToolIds(filePath);
      expect(result.changed).toBe(true);
      expect(result.backupPath!.length).toBeLessThanOrEqual(limit);
      const publish = rename.mock.calls.find(([, destination]) => destination === result.backupPath);
      expect(publish).toBeDefined();
      expect(String(publish![0]).length).toBeLessThanOrEqual(limit);
      expect(await readFile(result.backupPath!, 'utf8')).toBe(original);
      await writeFile(filePath, original);
      expect((await normalizeClaudeSessionJsonlToolIds(filePath)).backupPath).toBe(result.backupPath);
      await writeFile(result.backupPath!, 'keep this candidate');
      await writeFile(filePath, original);
      const alternate = await normalizeClaudeSessionJsonlToolIds(filePath);
      expect(alternate.backupPath!.length).toBeLessThanOrEqual(limit);
      expect(await readFile(result.backupPath!, 'utf8')).toBe('keep this candidate');
      expect(await readFile(alternate.backupPath!, 'utf8')).toBe(original);
    } finally {
      rename.mockRestore();
    }
  });

  it('preserves a damaged backup and publishes a complete stage left by an interrupted writer', async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'jsonl-normalize-'));
    const file = path.join(tmpDir, 'session.jsonl');
    const original = Buffer.concat([Buffer.from(assistantEntry('a1', [toolUse('Bash_210')]) + '\n{"text":"'), Buffer.from([0xe4])]);
    await writeFile(file, original, { mode: 0o600 });
    const first = await normalizeClaudeSessionJsonlToolIds(file);
    expect(await readFile(first.backupPath!)).toEqual(original);
    await writeFile(file, original);
    const damaged = Buffer.from(original);
    damaged[0] = 0;
    await writeFile(first.backupPath!, damaged);
    const { rename, stat } = await import('node:fs/promises');
    const digest = createHash('sha256').update(original).digest('hex');
    const oldBackup = file + '.bak.' + digest + '-' + ((await stat(file)).mode & 0o777).toString(8);
    const staged = oldBackup + '.pending-00000000-0000-4000-8000-000000000001';
    await writeFile(staged, original, { mode: 0o600 });
    const next = await normalizeClaudeSessionJsonlToolIds(file);
    expect(await readFile(first.backupPath!)).toEqual(damaged);
    expect(await readFile(next.backupPath!)).toEqual(original);
    expect(await readdir(tmpDir)).toHaveLength(3);
    await rename(next.backupPath!, oldBackup + '-1');
    await writeFile(file, original);
    expect((await normalizeClaudeSessionJsonlToolIds(file)).backupPath).toBe(oldBackup + '-1');
  });

  it('权限保留: 重写文件与 .bak 备份沿用原文件权限(不默认 0644 放宽)', async () => {
    const fsPromises = await import('node:fs/promises');
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'jsonl-normalize-'));
    const filePath = path.join(tmpDir, 'session.jsonl');
    const original = [
      assistantEntry('a1', [toolUse('Bash_210')]),
      userEntry('u1', [toolResult('Bash_210')]),
    ].join('\n') + '\n';
    await writeFile(filePath, original, { encoding: 'utf8', mode: 0o600 });
    const beforeMode = (await fsPromises.stat(filePath)).mode & 0o777;

    const result = await normalizeClaudeSessionJsonlToolIds(filePath);
    expect(result.changed).toBe(true);

    const afterMode = (await fsPromises.stat(filePath)).mode & 0o777;
    expect(afterMode).toBe(beforeMode);
    const bakMode = (await fsPromises.stat(result.backupPath!)).mode & 0o777;
    expect(bakMode).toBe(beforeMode);
  });

  it('Windows rename 覆盖目标抛 EEXIST 时降级为删除+rename 重试(copilot review)', async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'jsonl-normalize-'));
    const filePath = path.join(tmpDir, 'session.jsonl');
    const original = [
      assistantEntry('a1', [toolUse('Bash_210')]),
      userEntry('u1', [toolResult('Bash_210')]),
    ].join('\n') + '\n';
    await writeFile(filePath, original, 'utf8');

    const fsMod = await import('node:fs');
    const realRename = fsMod.promises.rename.bind(fsMod.promises);
    const renameSpy = vi
      .spyOn(fsMod.promises, 'rename')
      .mockImplementation(async (oldPath, newPath) => {
        if (newPath === filePath && renameSpy.mock.calls.filter(([, dest]) => dest === filePath).length === 1) {
          const err = new Error('EEXIST: file already exists') as NodeJS.ErrnoException;
          err.code = 'EEXIST';
          throw err;
        }
        return realRename(oldPath, newPath);
      });

    try {
      const result = await normalizeClaudeSessionJsonlToolIds(filePath);
      expect(result.changed).toBe(true);
      expect(renameSpy.mock.calls.filter(([, dest]) => dest === filePath)).toHaveLength(2);
      const rewritten = await readFile(filePath, 'utf8');
      expect(rewritten).toContain('Bash_x210');
      expect((await readdir(tmpDir)).filter((f) => f.endsWith('.tmp'))).toHaveLength(0);
    } finally {
      renameSpy.mockRestore();
    }
  });

  it('rename 降级失败时从 .bak 备份恢复,转录不丢且不抛错(copilot review)', async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'jsonl-normalize-'));
    const filePath = path.join(tmpDir, 'session.jsonl');
    const original = [
      assistantEntry('a1', [toolUse('Bash_210')]),
      userEntry('u1', [toolResult('Bash_210')]),
    ].join('\n') + '\n';
    await writeFile(filePath, original, 'utf8');

    const fsMod = await import('node:fs');
    const realRename = fsMod.promises.rename.bind(fsMod.promises);
    const renameSpy = vi
      .spyOn(fsMod.promises, 'rename')
      .mockImplementation(async (oldPath, newPath) => {
        if (newPath !== filePath) return realRename(oldPath, newPath);
        const err = new Error('EPERM: operation not permitted') as NodeJS.ErrnoException;
        err.code = 'EPERM';
        throw err;
      });

    try {
      const result = await normalizeClaudeSessionJsonlToolIds(filePath);
      expect(result.backupPath).toBeDefined();
      expect((await readdir(tmpDir)).filter((f) => f.endsWith('.tmp'))).toHaveLength(0);
      expect(await readFile(filePath, 'utf8')).toBe(original);
    } finally {
      renameSpy.mockRestore();
    }
  });

  it('streams multi-megabyte base64 transcripts with byte-identical results to text normalization', async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'jsonl-stream-parity-'));
    const filePath = path.join(tmpDir, 'large-session.jsonl');
    const bigImage = 'A'.repeat(140_000);
    const lines = [
      JSON.stringify({
        type: 'stream_event',
        uuid: 'ev-1',
        event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'Bash_210', name: 'Bash' } },
      }),
      assistantEntry('a1', [toolUse('Bash_210')]),
      JSON.stringify({
        type: 'user',
        uuid: 'img-1',
        message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', data: bigImage } }] },
      }),
      userEntry('u1', [toolResult('Bash_210')]),
      JSON.stringify({ type: 'progress', uuid: 'p1', parent_tool_use_id: 'Bash_210', tool_use_id: 'Bash_210' }),
      assistantEntry('a2', [toolUse('Bash_210')]),
      userEntry('u2', [toolResult('Bash_210')]),
      JSON.stringify({ type: 'summary', uuid: 's1', preceding_tool_use_ids: ['Bash_210', 'Bash_210'] }),
      JSON.stringify({
        type: 'user',
        uuid: 'img-2',
        message: { role: 'user', content: [{ type: 'text', text: `中文载荷${'B'.repeat(140_000)}` }] },
      }),
      '{"truncated":true',
    ];
    const original = lines.join('\n');
    await writeFile(filePath, original, 'utf8');

    const expected = normalizeClaudeJsonlToolIdsText(original);
    const actual = await normalizeClaudeSessionJsonlToolIds(filePath);

    expect(actual).toMatchObject({
      filePath,
      changed: expected.changed,
      lineCount: expected.lineCount,
      skipped: expected.skipped,
      dedupedBlockCount: expected.dedupedBlockCount,
      offsetBlockCount: expected.offsetBlockCount,
      duplicateIdCount: expected.duplicateIdCount,
      keptMalformedTailLine: expected.keptMalformedTailLine,
    });
    expect(actual.backupPath).toBeDefined();
    expect(await readFile(actual.backupPath!, 'utf8')).toBe(original);
    expect(await readFile(filePath, 'utf8')).toBe(expected.text);

    const secondPass = await normalizeClaudeSessionJsonlToolIds(filePath);
    expect(secondPass.changed).toBe(false);
    expect(secondPass.skipped).toBe(true);
    expect(secondPass.backupPath).toBeUndefined();
  });

  it('文件入口对压缩后结果副本与显式来源同父结果保持一致映射且幂等', async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'jsonl-source-uuid-'));
    const filePath = path.join(tmpDir, 'session.jsonl');
    const compactBoundary = JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'cb-file-1',
      logicalParentUuid: 'u2',
    });
    const original = [
      assistantEntry('a1', [{ type: 'tool_use', id: 'Edit_7', name: 'Edit', input: { note: 'Edit_7' } }], 'parent-p'),
      assistantEntry('a2', [{ type: 'tool_use', id: 'Edit_7', name: 'Edit', input: { note: 'Edit_7' } }], 'parent-p'),
      userEntry('u1', [toolResult('Edit_7', 'result 1')], 'parent-p', 'a1'),
      userEntry('u2', [toolResult('Edit_7', 'result 2')], 'parent-p', 'a2'),
      compactBoundary,
      userEntry('u2', [toolResult('Edit_7', 'result 2')], 'parent-p', 'a2'),
    ].join('\n') + '\n';
    await writeFile(filePath, original, 'utf8');

    const expected = normalizeClaudeJsonlToolIdsText(original);
    const actual = await normalizeClaudeSessionJsonlToolIds(filePath);
    expect(actual.changed).toBe(true);
    expect(actual.backupPath).toBeDefined();
    expect(await readFile(actual.backupPath!, 'utf8')).toBe(original);

    const rewritten = await readFile(filePath, 'utf8');
    expect(rewritten).toBe(expected.text);
    const rawLines = rewritten.trim().split('\n');
    expect(rawLines[4]).toBe(compactBoundary);
    const entries = parseEntries(rewritten);
    expect(contentOf(entries[0])[0].id).toBe('Edit_x7');
    expect((contentOf(entries[0])[0].input as Record<string, unknown>).note).toBe('Edit_7');
    expect(contentOf(entries[1])[0].id).toBe('Edit_7_dup2');
    expect(contentOf(entries[2])[0].tool_use_id).toBe('Edit_x7');
    expect(contentOf(entries[3])[0].tool_use_id).toBe('Edit_7_dup2');
    expect(contentOf(entries[5])[0].tool_use_id).toBe('Edit_7_dup2');

    const secondPass = await normalizeClaudeSessionJsonlToolIds(filePath);
    expect(secondPass.changed).toBe(false);
    expect(secondPass.skipped).toBe(true);
    expect(secondPass.backupPath).toBeUndefined();
  });
});
