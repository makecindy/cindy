import { describe, expect, it, vi } from 'vitest';
import { AcpSubagents } from './subagents.js';
import { AcpUpdateTranslator } from './translator.js';
import type { AcpRecord } from './protocol.js';

const big = (tag: string) => `${tag}:${'x'.repeat(250_000)}`;
const image = { kind: 'image' as const, data: 'aW1hZ2U=', mimeType: 'image/png' };

describe('AcpUpdateTranslator settled tool payloads', () => {
  it('clears result payloads on completion and ignores payloads from late updates while keeping small fields', () => {
    const translator = new AcpUpdateTranslator({ blockIdPrefix: 'settled' });
    const started = translator.handleUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'big',
      title: 'Read big',
      kind: 'read',
      status: 'in_progress',
      rawInput: { path: 'a.txt' },
    });
    const completed = translator.handleUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'big',
      title: 'Read big file',
      locations: [{ path: 'a.txt' }],
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: big('content') } }],
      rawOutput: big('rawOutput'),
    });
    expect(started.map(event => event.type)).toEqual(['tool_use']);
    expect(completed.map(event => event.type)).toEqual(['tool_use', 'tool_result_full', 'tool_result']);
    expect(completed[0]?.data).toMatchObject({ toolUseId: 'big', acpInputPatch: true });
    expect(completed[1]?.data).toMatchObject({
      toolUseId: 'big',
      isError: false,
      fullText: expect.stringContaining('content:'),
    });
    expect(completed[2]?.data).toEqual({ summary: 'done', toolUseIds: ['big'] });

    const tool = translator.getToolCall('big');
    expect(tool).toMatchObject({
      toolCallId: 'big',
      title: 'Read big file',
      kind: 'read',
      status: 'completed',
      locations: [{ path: 'a.txt' }],
      rawInput: { path: 'a.txt' },
    });
    expect(tool?.content).toBeUndefined();
    expect(tool?.rawOutput).toBeUndefined();

    const late = translator.handleUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'big',
      title: 'Read big file (late)',
      kind: 'execute',
      status: 'failed',
      locations: [{ path: 'late.txt' }],
      rawInput: { path: 'late.txt' },
      content: [{ type: 'content', content: { type: 'text', text: big('late-content') } }],
      rawOutput: big('late-rawOutput'),
    });
    expect(late).toEqual([]);
    const afterLate = translator.getToolCall('big');
    expect(afterLate).toMatchObject({
      toolCallId: 'big',
      title: 'Read big file (late)',
      kind: 'execute',
      status: 'failed',
      locations: [{ path: 'late.txt' }],
      rawInput: { path: 'a.txt' },
    });
    expect(afterLate?.content).toBeUndefined();
    expect(afterLate?.rawOutput).toBeUndefined();
    expect(translator.openToolCount()).toBe(0);
  });

  it('keeps normal, failed, and interrupted event output unchanged while clearing payloads', () => {
    const normal = new AcpUpdateTranslator({ blockIdPrefix: 'normal' });
    const normalEvents = [
      ...normal.handleUpdate({
        sessionUpdate: 'tool_call', toolCallId: 'ok', title: 'Read', kind: 'read',
        rawInput: { path: 'a' }, status: 'in_progress',
      }),
      ...normal.handleUpdate({
        sessionUpdate: 'tool_call_update', toolCallId: 'ok', status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'done' } }],
        rawOutput: big('normal-output'),
      }),
    ];
    expect(normalEvents).toEqual([
      { type: 'tool_use', data: { toolUseId: 'ok', toolName: 'Read', input: { path: 'a' }, acpKind: 'read' } },
      { type: 'tool_result_full', data: { toolUseId: 'ok', fullText: 'done', isError: false } },
      { type: 'tool_result', data: { summary: 'done', toolUseIds: ['ok'] } },
    ]);
    expect(normal.getToolCall('ok')?.content).toBeUndefined();
    expect(normal.getToolCall('ok')?.rawOutput).toBeUndefined();

    const failed = new AcpUpdateTranslator({ blockIdPrefix: 'failed' });
    const failedEvents = [
      ...failed.handleUpdate({
        sessionUpdate: 'tool_call', toolCallId: 'bad', title: 'Run', kind: 'execute',
        rawInput: { command: 'false' }, status: 'in_progress',
      }),
      ...failed.handleUpdate({
        sessionUpdate: 'tool_call_update', toolCallId: 'bad', status: 'failed',
        content: [{ type: 'content', content: { type: 'text', text: 'boom' } }],
        rawOutput: big('failed-output'),
      }),
    ];
    expect(failedEvents).toEqual([
      { type: 'tool_use', data: { toolUseId: 'bad', toolName: 'Run', input: { command: 'false' }, acpKind: 'execute' } },
      { type: 'tool_result_full', data: { toolUseId: 'bad', fullText: 'boom', isError: true } },
      { type: 'tool_result', data: { summary: 'failed', toolUseIds: ['bad'] } },
    ]);
    expect(failed.getToolCall('bad')?.content).toBeUndefined();
    expect(failed.getToolCall('bad')?.rawOutput).toBeUndefined();

    const interrupted = new AcpUpdateTranslator({ blockIdPrefix: 'interrupted' });
    const interruptedEvents = [
      ...interrupted.handleUpdate({
        sessionUpdate: 'tool_call', toolCallId: 'open', title: 'Run', kind: 'execute',
        rawInput: { command: 'sleep' }, status: 'in_progress',
        content: [{ type: 'content', content: { type: 'text', text: 'partial' } }],
        rawOutput: big('interrupted-output'),
      }),
      ...interrupted.settleOpenTools('interrupted'),
    ];
    expect(interruptedEvents).toEqual([
      { type: 'tool_use', data: { toolUseId: 'open', toolName: 'Run', input: { command: 'sleep' }, acpKind: 'execute' } },
      {
        type: 'tool_result_full',
        data: { toolUseId: 'open', fullText: 'partial', isError: true },
      },
      { type: 'tool_result', data: { summary: 'failed', toolUseIds: ['open'] } },
    ]);
    expect(interrupted.getToolCall('open')).toBeUndefined();
  });

  it('recovers Host receipt text and process media before clearing payloads', () => {
    const receiptMedia = { kind: 'image' as const, data: 'cmVjZWlwdA==', mimeType: 'image/jpeg' };
    const takeMcpToolResult = vi.fn(() => ({
      fullText: 'recovered host result',
      isError: true,
      processMedia: [receiptMedia],
    }));
    const translator = new AcpUpdateTranslator({
      blockIdPrefix: 'receipt',
      mcpServerNames: ['fixture'],
      takeMcpToolResult,
    });
    translator.handleUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'receipt-1',
      name: 'fixture___read',
      rawInput: { key: 'k' },
      status: 'in_progress',
    });
    const events = translator.handleUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'receipt-1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: '' } }],
    });
    expect(takeMcpToolResult).toHaveBeenCalledWith({
      serverName: 'fixture',
      toolName: 'read',
      input: { key: 'k' },
      requireExactInput: false,
    });
    expect(events.find(event => event.type === 'tool_result_full')?.data).toEqual({
      toolUseId: 'receipt-1',
      fullText: 'recovered host result',
      isError: true,
      processMedia: [receiptMedia],
    });
    expect(events.find(event => event.type === 'tool_result')?.data).toEqual({
      summary: 'failed',
      toolUseIds: ['receipt-1'],
    });
    const tool = translator.getToolCall('receipt-1');
    expect(tool?.rawInput).toEqual({ key: 'k' });
    expect(tool?.content).toBeUndefined();
    expect(tool?.rawOutput).toBeUndefined();
  });

  it('clears payloads when a permission rejection settles a tracked tool', () => {
    const translator = new AcpUpdateTranslator({ blockIdPrefix: 'rejected' });
    translator.handleUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'rejected',
      title: 'Run',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { command: 'rm -rf build' },
      content: [{ type: 'content', content: { type: 'text', text: big('rejected-content') } }],
      rawOutput: big('rejected-output'),
    });
    const events = translator.rejectToolCall('rejected', 'denied');
    expect(events).toEqual([
      { type: 'tool_result_full', data: { toolUseId: 'rejected', fullText: 'denied', isError: true } },
      { type: 'tool_result', data: { summary: 'failed', toolUseIds: ['rejected'] } },
    ]);
    const tool = translator.getToolCall('rejected');
    expect(tool).toMatchObject({ status: 'failed', rawInput: { command: 'rm -rf build' } });
    expect(tool?.content).toBeUndefined();
    expect(tool?.rawOutput).toBeUndefined();
  });

  it('keeps only diff targets on settlement and preserves them across content-less late updates', () => {
    const translator = new AcpUpdateTranslator({ blockIdPrefix: 'diffs' });
    const started = translator.handleUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'diff-1',
      title: 'Edit',
      kind: 'edit',
      status: 'in_progress',
    });
    const events = [...started, ...translator.handleUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'diff-1',
      status: 'completed',
      content: [
        { type: 'diff', path: 'src/new.ts', oldText: null, newText: big('new-file') },
        { type: 'diff', path: 'src/edited.ts', oldText: big('old-file'), newText: big('new-text') },
        { type: 'content', content: { type: 'text', text: big('summary') } },
      ],
      rawOutput: big('raw-output'),
    })];
    expect(events.map(event => event.type)).toEqual(['tool_use', 'tool_result_full', 'tool_result']);
    expect(events[1]?.data).toMatchObject({ toolUseId: 'diff-1', isError: false });
    const tool = translator.getToolCall('diff-1');
    expect(tool?.content).toEqual([
      { type: 'diff', path: 'src/new.ts', oldText: null },
      { type: 'diff', path: 'src/edited.ts', oldText: '' },
    ]);
    expect(tool?.rawOutput).toBeUndefined();
    expect(JSON.stringify(tool)).not.toContain('new-file');
    expect(JSON.stringify(tool)).not.toContain('raw-output');

    expect(translator.handleUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'diff-1',
      title: 'Edit (late)',
    })).toEqual([]);
    expect(translator.getToolCall('diff-1')?.content).toEqual(tool?.content);

    translator.handleUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'diff-1',
      content: [{ type: 'diff', path: 'src/late.ts', newText: big('late-new') }],
      rawOutput: big('late-output'),
    });
    expect(translator.getToolCall('diff-1')?.content).toEqual([{ type: 'diff', path: 'src/late.ts', oldText: '' }]);
    expect(translator.getToolCall('diff-1')?.rawOutput).toBeUndefined();
  });

  it('keeps image media output unchanged and clears the image payload afterwards', () => {
    const translator = new AcpUpdateTranslator({ blockIdPrefix: 'media' });
    translator.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'shot', name: 'screenshot' });
    const events = translator.handleUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'shot',
      status: 'completed',
      content: [
        { type: 'content', content: { type: 'text', text: 'captured' } },
        { type: 'content', content: image },
      ],
      rawOutput: { content: [image], padding: big('raw-media') },
    });
    expect(events.find(event => event.type === 'tool_result_full')?.data).toEqual({
      toolUseId: 'shot',
      fullText: 'captured',
      isError: false,
      processMedia: [image],
    });
    const tool = translator.getToolCall('shot');
    expect(tool?.content).toBeUndefined();
    expect(tool?.rawOutput).toBeUndefined();
  });

  it('clears child tool payloads without changing the child end timing', () => {
    const emitted: string[] = [];
    const translators: AcpUpdateTranslator[] = [];
    const subagents = new AcpSubagents(
      events => {
        for (const event of events) {
          const data = event.data as AcpRecord;
          emitted.push(`${event.type}:${String(data.status ?? (data.subagentObservation as { kind?: unknown } | undefined)?.kind ?? '')}`);
        }
      },
      prefix => {
        const translator = new AcpUpdateTranslator({ blockIdPrefix: prefix });
        translators.push(translator);
        return translator;
      },
    );
    subagents.announce('root', 'root', { sessionUpdate: 'subagent_update', sessionId: 'child', title: 'worker' });
    const child = subagents.get('child') as unknown as { translator: AcpUpdateTranslator };
    const finish = vi.spyOn(child.translator, 'finish');
    subagents.handle('root', 'child', {
      sessionUpdate: 'tool_call', toolCallId: 'child-tool', title: 'Read', kind: 'read',
      rawInput: { path: 'child.txt' }, status: 'in_progress',
    });
    subagents.handle('root', 'child', {
      sessionUpdate: 'tool_call_update', toolCallId: 'child-tool', status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: big('child-content') } }],
      rawOutput: big('child-rawOutput'),
    });
    expect(child.translator.getToolCall('child-tool')?.content).toBeUndefined();
    expect(child.translator.getToolCall('child-tool')?.rawOutput).toBeUndefined();
    expect(child.translator.getToolCall('child-tool')?.rawInput).toEqual({ path: 'child.txt' });
    subagents.handle('root', 'child', {
      sessionUpdate: 'tool_call_update', toolCallId: 'child-tool', title: 'Read (late)', kind: 'execute', status: 'failed',
      content: [{ type: 'content', content: { type: 'text', text: big('child-late') } }],
      rawOutput: big('child-late-raw'),
    });
    expect(child.translator.getToolCall('child-tool')).toMatchObject({
      title: 'Read (late)', kind: 'execute', status: 'failed', rawInput: { path: 'child.txt' },
    });
    expect(child.translator.getToolCall('child-tool')?.content).toBeUndefined();
    expect(child.translator.getToolCall('child-tool')?.rawOutput).toBeUndefined();
    subagents.announce('root', 'root', {
      sessionUpdate: 'subagent_update', sessionId: 'child', state: { state: 'idle', stopReason: 'end_turn' },
    });
    expect(finish).not.toHaveBeenCalled();
    expect(emitted).toContain('tool_result_full:');
    expect(emitted).toContain('agent_task_update:completed');
    expect(translators).toHaveLength(1);
    subagents.close();
    expect(subagents.get('child')).toBeUndefined();
  });
});
