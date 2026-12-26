import { describe, expect, it } from 'vitest';
import { codexSubagentItem } from '../codexSubagentItem.js';
import { buildSubagentConversation } from '../subagentConversation.js';

function transcript(item: Record<string, unknown>) {
  const both = [false, true].map((done, sequence) => ({
    ...codexSubagentItem({ id: 'sample', ...item }, 'child', done, sequence)!,
    sequence,
  }));
  return { both, detail: buildSubagentConversation(both).items[0] };
}

describe('Codex child transcript tool outcomes', () => {
  it.each([
    { type: 'commandExecution', command: 'sample', status: 'declined', aggregatedOutput: '' },
    { type: 'fileChange', changes: [], status: 'declined' },
    { type: 'dynamicToolCall', tool: 'sample', arguments: {}, status: 'completed', success: false },
  ])('marks the completed $type row unsuccessful without guessing the cause', item => {
    const { both, detail } = transcript(item);
    expect(both[0].isError).toBe(false);
    expect(detail).toMatchObject({ kind: 'tool', done: true, isError: true });
    expect(detail).toHaveProperty('result', item.type === 'fileChange' ? 'declined' : '');
  });

  it.each([
    { type: 'commandExecution', command: 'sample', status: 'completed', exitCode: 0, aggregatedOutput: 'declined' },
    { type: 'fileChange', changes: [], status: 'completed' },
    { type: 'dynamicToolCall', tool: 'sample', arguments: {}, status: 'completed', success: true },
    { type: 'dynamicToolCall', tool: 'sample', arguments: {}, status: 'completed' },
    { type: 'mcpToolCall', server: 'fixture', tool: 'sample', arguments: {}, success: false },
  ])('does not infer other failures from tool text or unrelated fields: $type', item => {
    expect(transcript(item).detail).toMatchObject({ kind: 'tool', done: true, isError: false });
  });

  it.each([
    ['app-server camelCase', { contentItems: [{ type: 'inputText', text: 'fixture denied' }] }],
    ['native rollout PascalCase', { content_items: [{ type: 'InputText', text: 'fixture denied' }] }],
    ['snake_case', { content_items: [{ type: 'input_text', text: 'fixture denied' }] }],
  ] as const)('preserves dynamic tool result text (%s)', (_label, fields) => {
    const { both, detail } = transcript({
      type: 'dynamicToolCall',
      tool: 'ask_user_question',
      arguments: { questions: [] },
      status: 'completed',
      success: false,
      ...fields,
    });
    expect(both[1]).toMatchObject({ role: 'tool', toolPhase: 'end', content: 'fixture denied', isError: true });
    expect(detail).toMatchObject({ kind: 'tool', done: true, isError: true, result: 'fixture denied' });
  });

  it.each([
    { type: 'commandExecution', command: 'sample', status: 'failed' },
    { type: 'commandExecution', command: 'sample', exit_code: 17 },
    { type: 'mcpToolCall', server: 'fixture', tool: 'sample', arguments: {}, error: { message: 'fixture failure' } },
  ])('preserves existing errors: $type', item => {
    expect(transcript(item).detail).toMatchObject({ kind: 'tool', done: true, isError: true });
  });
});
