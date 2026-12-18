import { describe, expect, it, vi } from 'vitest';
import * as agentTask from '@cindy/maker-shared/agent-task';
import { buildMessageRenderItems } from '@cindy/maker-shared/message-render';
import { CONTINUE_AFTER_ERROR_PROMPT } from '@cindy/maker-shared/synthetic-trigger';
import { normalizeRemoteMessages } from '@/session/messageNormalize';
import {
  buildMobileMessageRenderItems,
  markTurnFinalAssistants,
  scopeUnsettledToolsToActiveTail,
  type MobileMessageRenderItem,
  type MobileSubagentGroupItem,
} from '@/session/messageRenderModel';
import type { RemoteMessage } from '@/session/types';

let seq = 0;
function msg(patch: Partial<RemoteMessage> & Pick<RemoteMessage, 'role' | 'content'>): RemoteMessage {
  seq += 1;
  const id = patch.id ?? `m${seq}`;
  return {
    id,
    clientId: id,
    sessionId: 's1',
    toolUseId: null,
    agentMeta: null,
    createdAt: patch.createdAt ?? `2026-01-01T00:00:${String(seq).padStart(2, '0')}.000Z`,
    ...patch,
  };
}

function agentToolUse(toolUseId: string, opts: { description?: string; subagentType?: string; parentUuid?: string; createdAt?: string } = {}): RemoteMessage {
  return msg({
    role: 'tool_use',
    content: { toolUseId, toolName: 'Agent', input: { description: opts.description, subagent_type: opts.subagentType } },
    toolUseId,
    agentMeta: opts.parentUuid ? { parentUuid: opts.parentUuid } : null,
    createdAt: opts.createdAt,
  });
}

function childTool(toolName: string, parentUuid: string, createdAt?: string): RemoteMessage {
  const toolUseId = `t-${seq + 1}`;
  return msg({
    role: 'tool_use',
    content: { toolUseId, toolName, input: {} },
    toolUseId,
    agentMeta: { parentUuid },
    createdAt,
  });
}

function agentResult(toolUseId: string, content: string, createdAt?: string): RemoteMessage {
  return msg({ role: 'tool_result', content, toolUseId, createdAt });
}

function toolResult(id: string, toolUseId: string, content: string, createdAt?: string): RemoteMessage {
  return msg({ id, role: 'tool_result', content, toolUseId, createdAt });
}

function subagentGroups(items: readonly MobileMessageRenderItem[]): MobileSubagentGroupItem[] {
  return items.filter((item): item is MobileSubagentGroupItem => item.type === 'subagent_group');
}

function collectSourceIds(items: readonly MobileMessageRenderItem[]): string[] {
  const ids: string[] = [];
  const walk = (list: readonly MobileMessageRenderItem[]) => {
    for (const item of list) {
      if (item.type === 'message' || item.type === 'thinking') ids.push(item.message.source.id);
      else if (item.type === 'tool_group') item.tools.forEach((tool) => ids.push(tool.source.id));
      else if (item.type === 'work_group') walk(item.children as MobileMessageRenderItem[]);
      else if (item.type === 'subagent_group') walk(item.childItems);
    }
  };
  walk(items);
  return ids;
}

describe('subagent grouping (buildMobileMessageRenderItems)', () => {
  it('keeps ACP Agent and Task calls out of Claude nested groups and preserves their results', () => {
    const result = '<tool_use_error>example output</tool_use_error>';
    const rows = ['Agent', 'Task'].flatMap((toolName, index) => {
      const toolUseId = `acp-${index}`;
      return [
        msg({ role: 'tool_use', toolUseId, content: { toolUseId, toolName, acpKind: 'think' } }),
        agentResult(toolUseId, result),
      ];
    });
    expect(buildMobileMessageRenderItems(rows)).toMatchObject([{
      type: 'work_group',
      children: [{ type: 'tool_group', tools: [
        { label: 'Agent', secondaryBody: result },
        { label: 'Task', secondaryBody: result },
      ] }],
    }]);
  });

  it('classifies only visible Agent result IDs while preserving ordinary tool output and Agent timing', () => {
    const checked = vi.spyOn(agentTask, 'isSubagentResultError');
    try {
      const tool = childTool('Read', 'filter-agent', '2026-01-01T00:00:02.000Z');
      const items = buildMobileMessageRenderItems([
        agentToolUse('filter-agent', { createdAt: '2026-01-01T00:00:01.000Z' }),
        tool,
        msg({ role: 'tool_result', toolUseId: tool.toolUseId,
          content: [{ type: 'text', text: 'ordinary tool output (not Agent metadata)' }],
          createdAt: '2026-01-01T00:00:03.000Z' }),
        msg({ role: 'tool_result', toolUseId: 'offscreen-agent-id',
          content: '<tool_use_error>off-screen result</tool_use_error>',
          createdAt: '2026-01-01T00:00:04.000Z' }),
        msg({ role: 'tool_result', toolUseId: null,
          content: { toolUseId: 'filter-agent', text: '<tool_use_error>Agent launch failed</tool_use_error>' },
          createdAt: '2026-01-01T00:00:05.000Z' }),
      ]);
      const [group] = subagentGroups(items);
      expect(group).toMatchObject({ status: 'failed', durationMs: 4000 });
      expect(collectSourceIds(group.childItems)).toContain(tool.id);
      expect(checked.mock.calls.map(([text]) => text)).toEqual([
        '<tool_use_error>Agent launch failed</tool_use_error>',
      ]);
    } finally {
      checked.mockRestore();
    }
  });

  it.each([
    { streaming: false, autoResume: false },
    { streaming: true, autoResume: false },
    { streaming: false, autoResume: true },
    { streaming: true, autoResume: true },
  ])('folds progress across Agent segments on recovery (%j)', ({ streaming, autoResume }) => {
    seq = 0;
    const messages = [
      msg({ id: 'u', role: 'user', content: 'go' }),
      msg({ id: 'progress', role: 'assistant', content: 'Starting research' }),
      agentToolUse('A1'),
      msg({ id: 'between', role: 'assistant', content: 'Checking another source', agentMeta: { turnCompleted: true } }),
      agentToolUse('A2'),
      msg({ id: 'error', role: 'error', content: 'Interrupted' }),
      msg({ id: 'resume', role: 'user', content: CONTINUE_AFTER_ERROR_PROMPT, agentMeta: autoResume ? { autoResume: true } : null }),
      msg({ id: 'active', role: 'assistant', content: 'Continuing' }),
    ].map((message, index) => ({ ...message, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString() }));
    const items = buildMobileMessageRenderItems(messages, { isSessionStreaming: streaming });
    expect(items.map(item => item.type)).toEqual([
      'message', 'work_group', 'subagent_group', 'work_group', 'subagent_group', 'message', 'message',
      ...(autoResume ? ['message'] : []),
    ]);
    for (const [index, id] of [[1, 'progress'], [3, 'between']] as const) {
      const item = items[index];
      expect(item.type).toBe('work_group');
      if (item.type !== 'work_group') throw new Error('Expected folded progress');
      expect(item.isStreaming).toBe(false);
      expect(collectSourceIds(item.children)).toEqual([id]);
    }
    expect(collectSourceIds(items)).toEqual(['u', 'progress', 'between', 'error', ...(autoResume ? ['resume'] : []), 'active']);

    const steer = msg({ id: 'steer', role: 'user', content: 'Check this too', agentMeta: { delivery: 'steer' }, createdAt: '2026-01-01T00:00:02.500Z' });
    const withSteer = [...messages.slice(0, 3), steer, ...messages.slice(3)];
    const steered = buildMobileMessageRenderItems(withSteer, { isSessionStreaming: streaming });
    expect(steered.map(item => item.type)).toEqual([
      'message', 'work_group', 'subagent_group', 'message', 'work_group', 'subagent_group', 'message',
      ...(autoResume ? ['message'] : []), 'message',
    ]);
    expect(collectSourceIds(steered)).toEqual(['u', 'progress', 'steer', 'between', 'error', ...(autoResume ? ['resume'] : []), 'active']);

    const gapped = messages.map((message, index) => index < 2 ? message : {
      ...message, createdAt: new Date(Date.parse(message.createdAt!) + 48 * 60 * 60_000).toISOString(),
    });
    const afterGap = buildMobileMessageRenderItems(gapped, { isSessionStreaming: streaming });
    expect(afterGap[1].type).toBe('message');
    expect(afterGap[3].type).toBe('work_group');
    expect(collectSourceIds(afterGap)).toEqual(collectSourceIds(items));

    const ordinaryBoundary = msg({ id: 'other', role: 'user', content: 'Another request', createdAt: '2026-01-01T00:00:02.500Z' });
    messages.splice(3, 0, ordinaryBoundary);
    const separated = buildMobileMessageRenderItems(messages, { isSessionStreaming: streaming });
    expect(separated[1].type).toBe('message');
    expect(collectSourceIds(separated).filter(id => id === 'progress')).toEqual(['progress']);
  });

  it.each([1, 2, 7])('preserves history paragraph order through %s nesting levels and fallback', (depth) => {
    const parents = Array.from({ length: depth }, (_, index) => agentToolUse(`order-A${index}`, {
      parentUuid: index === 0 ? undefined : `order-A${index - 1}`,
      createdAt: `2026-01-01T00:00:0${index}.000Z`,
    }));
    const paragraphs = ['first', 'second', 'third'].map((id, index) => msg({
      id, role: 'assistant', content: id,
      agentMeta: { parentUuid: `order-A${depth === 7 && index === 1 ? 5 : depth - 1}`, isStreaming: index > 0 },
      createdAt: `2026-01-01T00:00:${30 - index}.000Z`,
    }));
    const messages = [...parents, ...paragraphs];
    const original = structuredClone(messages);
    const paragraphIds = (preserveSourceOrder: boolean) => collectSourceIds(buildMobileMessageRenderItems(
      messages, { preserveSourceOrder, isSessionStreaming: true },
    )).filter(id => paragraphs.some(message => message.id === id));
    expect(paragraphIds(true)).toEqual(['first', 'second', 'third']);
    expect(paragraphIds(false)).toEqual(['third', 'second', 'first']);
    expect(messages).toEqual(original);
  });

  it.each(['A1', 'chatcmpl-tool-a1b2c3d4e5f60718'])(
    'replaces a top-level Agent tool_use with a subagent_group nesting its children (%s)', (parentUuid) => {
      const items = buildMobileMessageRenderItems([
        msg({ id: 'u', role: 'user', content: { text: 'go' }, createdAt: '2026-01-01T00:00:01.000Z' }),
        agentToolUse(parentUuid, { description: '调研', subagentType: 'Explore', createdAt: '2026-01-01T00:00:02.000Z' }),
        childTool('Bash', parentUuid, '2026-01-01T00:00:03.000Z'),
        childTool('Read', parentUuid, '2026-01-01T00:00:04.000Z'),
        agentResult(parentUuid, '调研完成,结论 X', '2026-01-01T00:00:05.000Z'),
      ]);

      const groups = subagentGroups(items);
      expect(groups).toHaveLength(1);
      const g = groups[0];
      expect(g.header).toEqual({ description: '调研', subagentType: 'Explore' });
      expect(g.summary).toBe('调研完成,结论 X');
      expect(g.status).toBe('completed');
      expect(g.durationMs).toBe(3000);
      expect(g.childItems.length).toBeGreaterThan(0);
      const topToolGroups = items.filter((i) => i.type === 'tool_group');
      expect(topToolGroups).toHaveLength(0);
    },
  );

  it('recurses for nested sub-agents (2 levels)', () => {
    const items = buildMobileMessageRenderItems([
      agentToolUse('A1', { subagentType: 'general-purpose', createdAt: '2026-01-01T00:00:01.000Z' }),
      agentToolUse('A2', { subagentType: 'Explore', parentUuid: 'A1', createdAt: '2026-01-01T00:00:02.000Z' }),
      childTool('Bash', 'A2', '2026-01-01T00:00:03.000Z'),
      agentResult('A2', 'inner done', '2026-01-01T00:00:04.000Z'),
      agentResult('A1', 'outer done', '2026-01-01T00:00:05.000Z'),
    ]);
    const groups = subagentGroups(items);
    expect(groups).toHaveLength(1);
    const inner = subagentGroups(groups[0].childItems);
    expect(inner).toHaveLength(1);
    expect(inner[0].header.subagentType).toBe('Explore');
    expect(inner[0].summary).toBe('inner done');
  });

  it('keeps parallel/interleaved agents separated by parentUuid, not by time order', () => {
    const items = buildMobileMessageRenderItems([
      agentToolUse('A1', { subagentType: 'one', createdAt: '2026-01-01T00:00:01.000Z' }),
      agentToolUse('A2', { subagentType: 'two', createdAt: '2026-01-01T00:00:02.000Z' }),
      childTool('Bash', 'A2', '2026-01-01T00:00:03.000Z'),
      childTool('Read', 'A1', '2026-01-01T00:00:04.000Z'),
      agentResult('A1', 'a1 done', '2026-01-01T00:00:05.000Z'),
      agentResult('A2', 'a2 done', '2026-01-01T00:00:06.000Z'),
    ]);
    const groups = subagentGroups(items);
    expect(groups.map((g) => g.header.subagentType)).toEqual(['one', 'two']);
    expect(groups[0].childItems.length).toBeGreaterThan(0);
    expect(groups[1].childItems.length).toBeGreaterThan(0);
  });

  it('handles an empty sub-agent (no children) without crashing', () => {
    const items = buildMobileMessageRenderItems([
      agentToolUse('A1', { subagentType: 'Explore', createdAt: '2026-01-01T00:00:01.000Z' }),
      agentResult('A1', 'nothing to do', '2026-01-01T00:00:02.000Z'),
    ]);
    const groups = subagentGroups(items);
    expect(groups).toHaveLength(1);
    expect(groups[0].childItems).toEqual([]);
    expect(groups[0].status).toBe('completed');
  });

  it('历史 Agent 缺 toolUseId 时,从已配对的 secondaryBody 恢复 failed 终态', () => {
    const items = buildMobileMessageRenderItems([
      msg({
        id: 'legacy-agent',
        role: 'tool_use',
        content: { toolUseId: null, toolName: 'Agent', input: { description: 'legacy' } },
        toolUseId: null,
        createdAt: '2026-01-01T00:00:01.000Z',
      }),
      msg({
        id: 'legacy-result',
        role: 'tool_result',
        content: '<tool_use_error>legacy boom</tool_use_error>',
        toolUseId: null,
        createdAt: '2026-01-01T00:00:02.000Z',
      }),
    ]);
    const groups = subagentGroups(items);
    expect(groups).toHaveLength(1);
    expect(groups[0].status).toBe('failed');
  });

  it('带 toolUseId 的在跑 Agent 即使有邻接 secondaryBody 也不提前收口', () => {
    const items = buildMobileMessageRenderItems([
      agentToolUse('A1', { subagentType: 'Explore', createdAt: '2026-01-01T00:00:01.000Z' }),
      childTool('Bash', 'A1', '2026-01-01T00:00:02.000Z'),
      toolResult('other-1', 'tu-other', '<tool_use_error>not the agent result</tool_use_error>'),
    ], { isSessionStreaming: true });
    const groups = subagentGroups(items);
    expect(groups).toHaveLength(1);
    expect(groups[0].status).toBe('running');
  });

  it('marks status running when no closing tool_result and session is streaming', () => {
    const items = buildMobileMessageRenderItems([
      agentToolUse('A1', { subagentType: 'Explore', createdAt: '2026-01-01T00:00:01.000Z' }),
      childTool('Bash', 'A1', '2026-01-01T00:00:02.000Z'),
    ], { isSessionStreaming: true });
    expect(subagentGroups(items)[0].status).toBe('running');
  });

  it('stays completed even when the summary text mentions error/失败 (no keyword false-positive)', () => {
    const items = buildMobileMessageRenderItems([
      agentToolUse('A1', { subagentType: 'general-purpose', createdAt: '2026-01-01T00:00:01.000Z' }),
      agentResult(
        'A1',
        '审查完成:发现 3 处 error handling 缺陷与一个会抛 exception 的失败分支,均已修复。',
        '2026-01-01T00:00:02.000Z',
      ),
    ]);
    const group = subagentGroups(items)[0];
    expect(group.status).toBe('completed');
    expect(group.status).not.toBe('failed');
  });

  it.each(['failed', 'stopped'] as const)(
    'uses the persisted %s terminal state for a nested Agent group',
    (status) => {
      const items = buildMobileMessageRenderItems([
        msg({
          id: 'agent',
          role: 'tool_use',
          toolUseId: 'toolu-agent',
          content: { toolUseId: 'toolu-agent', toolName: 'Agent', input: { description: 'Review' } },
          agentMeta: { agentTaskStatus: status },
        }),
        msg({
          id: 'result',
          role: 'tool_result',
          toolUseId: 'toolu-agent',
          content: 'finished with a terminal outcome',
        }),
      ]);

      expect(subagentGroups(items)[0].status).toBe(status);
    },
  );

  it('restores failed for a replayed protocol error result (<tool_use_error>)', () => {
    const items = buildMobileMessageRenderItems([
      agentToolUse('A1', { subagentType: 'Explore', createdAt: '2026-01-01T00:00:01.000Z' }),
      agentResult('A1', '<tool_use_error>Agent launch failed: model unavailable</tool_use_error>', '2026-01-01T00:00:02.000Z'),
    ]);
    const group = subagentGroups(items)[0];
    expect(group.status).toBe('failed');
  });

  it('keeps completed when only a nested block array result mentions tool_use_error mid-text (prefix match only)', () => {
    const items = buildMobileMessageRenderItems([
      agentToolUse('A1', { subagentType: 'Explore', createdAt: '2026-01-01T00:00:01.000Z' }),
      msg({
        role: 'tool_result',
        toolUseId: 'A1',
        createdAt: '2026-01-01T00:00:02.000Z',
        content: [{ type: 'text', text: '总结:<tool_use_error> 是 SDK 的错误标记格式,本次任务已完整解析并修复它。' }],
      }),
    ]);
    expect(subagentGroups(items)[0].status).toBe('completed');
  });

  it('still prefers the persisted terminal status over the protocol error fallback', () => {
    const items = buildMobileMessageRenderItems([
      msg({
        id: 'agent',
        role: 'tool_use',
        toolUseId: 'toolu-agent',
        content: { toolUseId: 'toolu-agent', toolName: 'Agent', input: { description: 'Retry' } },
        agentMeta: { agentTaskStatus: 'stopped' },
      }),
      msg({
        id: 'result',
        role: 'tool_result',
        toolUseId: 'toolu-agent',
        content: '<tool_use_error>stale error from earlier attempt</tool_use_error>',
      }),
    ]);
    expect(subagentGroups(items)[0].status).toBe('stopped');
  });

  it('leaves an ordinary session (no Agent / no parentUuid) byte-identical to the shared builder', () => {
    const messages = [
      msg({ id: 'u', role: 'user', content: { text: 'hi' }, createdAt: '2026-01-01T00:00:01.000Z' }),
      msg({ id: 't', role: 'tool_use', content: { toolUseId: 'x', toolName: 'Read', input: {} }, toolUseId: 'x', createdAt: '2026-01-01T00:00:02.000Z' }),
      msg({ id: 'a', role: 'assistant', content: 'done', createdAt: '2026-01-01T00:00:03.000Z' }),
    ];
    const reference = normalizeRemoteMessages(messages);
    scopeUnsettledToolsToActiveTail(reference);
    markTurnFinalAssistants(reference, false);
    expect(buildMobileMessageRenderItems(messages)).toEqual(
      buildMessageRenderItems(reference),
    );
    expect(subagentGroups(buildMobileMessageRenderItems(messages))).toHaveLength(0);
  });

  it('terminates and bounds nesting when the parent chain exceeds the depth cap', () => {
    const rows: RemoteMessage[] = [];
    for (let i = 0; i <= 6; i += 1) {
      rows.push(agentToolUse(`A${i}`, {
        subagentType: `lv${i}`,
        parentUuid: i === 0 ? undefined : `A${i - 1}`,
        createdAt: `2026-01-01T00:01:0${i}.000Z`,
      }));
    }
    let items: MobileMessageRenderItem[] = [];
    expect(() => { items = buildMobileMessageRenderItems(rows); }).not.toThrow();
    expect(subagentGroups(items)).toHaveLength(1);
    let depth = 0;
    let cursor = subagentGroups(items);
    while (cursor.length > 0) {
      depth += 1;
      cursor = subagentGroups(cursor[0].childItems);
      if (depth > 10) break;
    }
    expect(depth).toBeLessThanOrEqual(5);
  });

  it('flat-renders orphan children whose parent Agent is outside the window (F1: no silent drop)', () => {
    const orphan1 = childTool('Read', 'AGENT_OUTSIDE_WINDOW', '2026-01-01T00:00:05.000Z');
    const orphan2 = childTool('Grep', 'AGENT_OUTSIDE_WINDOW', '2026-01-01T00:00:06.000Z');
    const inWindowChild = childTool('Bash', 'A1', '2026-01-01T00:00:03.000Z');
    const items = buildMobileMessageRenderItems([
      agentToolUse('A1', { subagentType: 'Explore', createdAt: '2026-01-01T00:00:02.000Z' }),
      inWindowChild,
      agentResult('A1', 'done', '2026-01-01T00:00:04.000Z'),
      orphan1,
      orphan2,
    ]);

    const collected = collectSourceIds(items);
    expect(collected).toContain(orphan1.id);
    expect(collected).toContain(orphan2.id);
    expect(collected).toContain(inWindowChild.id);
    expect(new Set(collected).size).toBe(collected.length);
    expect(collected).toHaveLength(3);
    expect(subagentGroups(items)).toHaveLength(1);
  });
});
