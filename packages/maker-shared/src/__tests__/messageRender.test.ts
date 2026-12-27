import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  buildMessageRenderItems,
  createLivePlanTracker,
  dedupeToolMediaByUrl,
  extractPlanTodos,
  extractTodosFromSourceMessage,
  findLatestMessageTodoInsertion,
  findMessageTodoInsertions,
  formatDuration,
  getLatestMessageTodoState,
  isSubagentParentToolUseId,
  type MessageRenderItem,
  type MessageRenderNormalizedMessage,
  type MessageRenderSourceMessageLike,
} from '../messageRender.js';
import type { AgentTaskUpdate } from '../agentTask.js';

type FixtureSource = MessageRenderSourceMessageLike & {
  id: string;
  clientId: string;
  content: unknown;
  createdAt: string;
};

type FixtureMessage = MessageRenderNormalizedMessage<FixtureSource>;

function source(
  id: string,
  content: unknown,
  seconds: number,
): FixtureSource {
  return {
    id,
    clientId: id,
    content,
    createdAt: at(seconds),
  };
}

function message(
  patch: Partial<FixtureMessage> & Pick<FixtureMessage, 'kind' | 'source'>,
): FixtureMessage {
  return {
    key: patch.source.clientId,
    label: patch.kind,
    body: '',
    createdAt: patch.source.createdAt,
    ...patch,
  };
}

function at(seconds: number): string {
  return `2026-01-01T00:00:${String(seconds).padStart(2, '0')}.000Z`;
}

describe('message render shared model', () => {
  it('keeps rich-answer media once per turn without losing other artifacts or tool history', () => {
    const url = 'cindy-media://blobs/video.mp4';
    const body = '```cindy-ui\n' + JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'v', kind: 'video', props: { src: url } }) + '\n```';
    const tool = message({ kind: 'tool', source: source('video', {}, 1), media: [{ kind: 'video', url }, { kind: 'image', url: 'other.png' }] });
    const answer = message({ kind: 'assistant', source: source('answer', body, 2), body, turnCompleted: true });
    const artifacts = (rows: FixtureMessage[]) => buildMessageRenderItems(rows).flatMap(item => item.type === 'tool_media' ? item.tools.flatMap(t => t.media ?? []) : []);
    expect(artifacts([tool, answer]).map(m => m.url)).toEqual(['other.png']);
    expect(tool.media).toHaveLength(2);
    expect(artifacts([tool, { ...answer, isStreaming: true }])).toHaveLength(2);
    expect(artifacts([tool, message({ kind: 'user', source: { ...source('next', 'again', 2), role: 'user' } }), answer])).toHaveLength(2);
    expect(artifacts([tool, { ...answer, body: '````markdown\n' + body + '\n````' }])).toHaveLength(2);
    const removed = body.replace('\n```', '\n' + JSON.stringify({ seq: 2, op: 'remove', id: 'v' }) + '\n```');
    expect(artifacts([tool, { ...answer, body: removed }])).toHaveLength(2);
  });

  it('still drops media the reply shows when the same tool result also carries a turn-end card', () => {
    const url = 'cindy-media://blobs/video.mp4';
    const body = '```cindy-ui\n' + JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'v', kind: 'video', props: { src: url } }) + '\n```';
    const tool = message({ kind: 'tool', source: source('video', {}, 1), media: [{ kind: 'video', url }, { kind: 'image', url: 'other.png' }],
      cardIds: ['turn-end-card'], turnEndCardIds: ['turn-end-card'] });
    const answer = message({ kind: 'assistant', source: source('answer', body, 2), body, turnCompleted: true });
    const media = buildMessageRenderItems([tool, answer]).flatMap(item => item.type === 'tool_media' ? item.tools.flatMap(t => t.media ?? []) : []);
    expect(media.map(m => m.url)).toEqual(['other.png']);
  });

  it('keeps sealed work folded while subsequent work in the same turn remains active', () => {
    const messages = [
      message({ kind: 'user', source: source('u1', 'start', 1), body: 'start' }),
      message({ kind: 'thinking', source: source('think1', 'Checking', 2), body: 'Checking' }),
      message({ kind: 'assistant', source: source('progress1', 'Checking more', 3), body: 'Checking more' }),
      message({ kind: 'tool', source: source('read1', { toolName: 'Read', input: {} }, 4), body: 'Read', label: 'Read' }),
      message({ kind: 'assistant', source: source('final1', 'Done', 5), body: 'Done', turnCompleted: true }),
    ];
    const completed = buildMessageRenderItems(messages);
    expect(completed.map((item) => item.key)).toEqual(['message-u1', 'work-summary-think1', 'message-final1']);
    expect(buildMessageRenderItems(messages, { isSessionStreaming: true })).toEqual(completed);
    const continued = buildMessageRenderItems([
      ...messages,
      message({ kind: 'thinking', source: source('next-think', 'Continuing', 6), body: 'Continuing', isStreaming: true }),
    ], { isSessionStreaming: true });
    expect(continued.slice(0, completed.length)).toEqual(completed);
    expect(continued.at(-1)).toMatchObject({ key: 'work-next-think', isStreaming: true });
  });

  function answeredTurnWithTailThinking(tailStart: string, answers = 1): FixtureMessage[] {
    return [
      message({ kind: 'user', source: source('u1', 'start', 1), body: 'start' }),
      message({
        kind: 'thinking',
        source: source('think1', { text: 'Checking', durationMs: 3000 }, 2),
        body: 'Checking',
      }),
      {
        ...message({
          kind: 'tool',
          source: source('read1', { toolName: 'Read', input: { file_path: '/repo/a.ts' } }, 5),
          body: 'Read(/repo/a.ts)',
          label: 'Read',
        }),
        settledAt: '2026-01-01T00:00:08.000Z',
      },
      message({
        kind: 'assistant',
        source: source('final1', answers > 1 ? '# Report\n详情' : 'Done', 9),
        body: answers > 1 ? '# Report\n详情' : 'Done',
        turnCompleted: true,
      }),
      ...(answers > 1
        ? [message({ kind: 'assistant', source: source('final2', 'Also done', 10), body: 'Also done', turnCompleted: true })]
        : []),
      message({
        kind: 'thinking',
        source: {
          id: 'think2',
          clientId: 'think2',
          content: { text: 'Signing off', durationMs: 1200 },
          createdAt: tailStart,
        },
        body: 'Signing off',
      }),
    ];
  }

  it('folds a thinking block persisted after the final answer back into its run', () => {
    const items = buildMessageRenderItems(answeredTurnWithTailThinking('2026-01-01T00:00:08.700Z'));

    expect(items.map((item) => item.key)).toEqual(['message-u1', 'work-think1', 'message-final1']);
    const group = expectType(items[1], 'work_group');
    expect(group.durationMs).toBe(8000);
    expect(group.children.map((child) => child.key)).toEqual([
      'thinking-think1',
      'tools-read1',
      'thinking-think2',
    ]);
  });

  it.each(['2026-01-01T00:00:08.700Z', '2026-01-01T00:00:09.500Z'])(
    'keeps the fold target across consecutive final answers (tail at %s)',
    (tailStart) => {
      const items = buildMessageRenderItems(answeredTurnWithTailThinking(tailStart, 2));

      expect(items.map((item) => item.key)).toEqual([
        'message-u1',
        'work-think1',
        'message-final1',
        'message-final2',
      ]);
    },
  );

  it('keeps work that starts after the final answer in its own segment', () => {
    const items = buildMessageRenderItems(answeredTurnWithTailThinking('2026-01-01T00:00:10.000Z'));

    expect(items.map((item) => item.key)).toEqual([
      'message-u1',
      'work-think1',
      'message-final1',
      'work-think2',
    ]);
  });

  it('groups consecutive normalized tools before the final answer', () => {
    const items = buildMessageRenderItems([
      message({
        kind: 'tool',
        source: source('read-1', { toolName: 'Read', input: { file_path: '/repo/a.ts' } }, 1),
        label: 'Read',
        body: 'Read(/repo/a.ts)',
      }),
      message({
        kind: 'tool',
        source: source('grep-1', { toolName: 'Grep', input: { pattern: 'TODO' } }, 2),
        label: 'Grep',
        body: 'Grep(TODO)',
      }),
      message({
        kind: 'assistant',
        source: source('answer', 'done', 10),
        label: 'assistant',
        body: 'done',
      }),
    ]);

    expect(items.map((item) => item.type)).toEqual(['work_group', 'message']);
    const group = expectType(items[0], 'work_group');
    expect(group.children).toHaveLength(1);
    const tools = expectType(group.children[0], 'tool_group');
    expect(tools.key).toBe('tools-read-1');
    expect(tools.tools.map((tool) => [tool.label, tool.body])).toEqual([
      ['Read', 'Read(/repo/a.ts)'],
      ['Grep', 'Grep(TODO)'],
    ]);
  });

  it('extracts TodoWrite updates into one stable todo card', () => {
    const todo1 = source('todo-1', {
      toolName: 'TodoWrite',
      input: {
        todos: [
          { content: 'Inspect desktop flow', status: 'in_progress' },
          { content: 'Patch mobile UI', status: 'pending' },
        ],
      },
    }, 1);
    const todo2 = source('todo-2', {
      toolName: 'TodoWrite',
      input: {
        todos: [
          { content: 'Inspect desktop flow', status: 'completed' },
          { content: 'Patch mobile UI', status: 'in_progress' },
        ],
      },
    }, 2);

    expect(extractTodosFromSourceMessage(todo1)).toEqual([
      { content: 'Inspect desktop flow', status: 'in_progress', activeForm: undefined },
      { content: 'Patch mobile UI', status: 'pending', activeForm: undefined },
    ]);

    const items = buildMessageRenderItems([
      message({ kind: 'tool', source: todo1, label: 'TodoWrite', body: 'TodoWrite()' }),
      message({ kind: 'tool', source: todo2, label: 'TodoWrite', body: 'TodoWrite()' }),
      message({ kind: 'assistant', source: source('answer', 'patched', 5), body: 'patched', label: 'assistant' }),
    ]);

    expect(items.map((item) => item.type)).toEqual(['todo', 'message']);
    const todo = expectType(items[0], 'todo');
    expect(todo.key).toBe('todo-todo-1');
    expect(todo.todos).toEqual([
      { content: 'Inspect desktop flow', status: 'completed', activeForm: undefined },
      { content: 'Patch mobile UI', status: 'in_progress', activeForm: undefined },
    ]);
  });

  it('folds thinking, tools, todo, and intermediate assistant text before the final answer', () => {
    const items = buildMessageRenderItems([
      message({ kind: 'user', source: source('user', 'start', 1), body: 'start', label: 'user' }),
      message({
        kind: 'thinking',
        source: source('thinking', { text: 'checking', durationMs: 1200, isRedacted: false }, 2),
        body: 'checking',
        label: 'thinking',
      }),
      message({
        kind: 'tool',
        source: source('read-1', { toolName: 'Read', input: { file_path: '/repo/a.ts' } }, 3),
        label: 'Read',
        body: 'Read(/repo/a.ts)',
      }),
      message({
        kind: 'assistant',
        source: source('mid', 'I found the file.', 4),
        body: 'I found the file.',
        label: 'assistant',
      }),
      message({
        kind: 'tool',
        source: source('todo-1', {
          toolName: 'TodoWrite',
          input: { todos: [{ content: 'Implement', status: 'completed' }] },
        }, 5),
        label: 'TodoWrite',
        body: 'TodoWrite()',
      }),
      message({
        kind: 'assistant',
        source: source('final', 'Final answer', 8),
        body: 'Final answer',
        label: 'assistant',
      }),
    ]);

    expect(items.map((item) => item.type)).toEqual(['message', 'work_group', 'todo', 'message']);
    const group = expectType(items[1], 'work_group');
    expect(group.key).toBe('work-summary-thinking');
    expect(group.durationMs).toBe(3000);
    expect(group.children.map((child) => child.type)).toEqual([
      'work_group',
      'message',
    ]);
    const activityGroup = expectType(group.children[0], 'work_group');
    expect(activityGroup.key).toBe('work-thinking');
    expect(activityGroup.children.map((child) => child.type)).toEqual(['thinking', 'tool_group']);
    const todo = expectType(items[2], 'todo');
    expect(todo.todos).toEqual([{ content: 'Implement', status: 'completed', activeForm: undefined }]);
  });

  function backgroundContinuation(mainSummary: string): MessageRenderItem<FixtureMessage>[] {
    return buildMessageRenderItems([
      message({ kind: 'user', source: source('user', 'start', 1), body: 'start', label: 'user' }),
      message({
        kind: 'thinking',
        source: source('main-thinking', { text: 'working', durationMs: 1000 }, 2),
        body: 'working',
        label: 'thinking',
      }),
      message({
        kind: 'assistant',
        source: source('main-summary', mainSummary, 4),
        body: mainSummary,
        label: 'assistant',
        turnCompleted: true,
      }),
      message({
        kind: 'tool',
        source: source('gate', { toolName: 'Bash', input: { command: 'check gate' } }, 5),
        label: 'Bash',
        body: 'Bash(check gate)',
      }),
      message({
        kind: 'assistant',
        source: source('gate-followup', 'gate passed', 8),
        body: 'gate passed',
        label: 'assistant',
        turnCompleted: true,
      }),
    ]);
  }

  it('folds earlier short sealed replies when background work auto-continues the turn', () => {
    const items = backgroundContinuation('Agents are still running; waiting for them.');

    expect(items.map((item) => item.type)).toEqual(['message', 'work_group', 'message']);
    expect(expectType(items[2], 'message').message.key).toBe('gate-followup');
  });

  it('keeps an earlier sealed delivery-prose summary visible across a background auto-continuation', () => {
    const items = backgroundContinuation('## Summary\n\n- implemented\n- tested\n- verified');

    expect(items.map((item) => item.type)).toEqual([
      'message',
      'work_group',
      'message',
      'work_group',
      'message',
    ]);
    expect(expectType(items[2], 'message').message.key).toBe('main-summary');
    expect(expectType(items[4], 'message').message.key).toBe('gate-followup');
  });

  it('keeps consecutive final-answer blocks before a sealed SDK turn outside the work fold', () => {
    const items = buildMessageRenderItems([
      message({
        kind: 'tool',
        source: source('work', { toolName: 'Read', input: {} }, 1),
        body: 'Read()',
        label: 'Read',
      }),
      message({
        kind: 'assistant',
        source: source('summary-1', 'part 1', 2),
        body: 'part 1',
        label: 'assistant',
      }),
      message({
        kind: 'assistant',
        source: source('summary-2', 'part 2', 3),
        body: 'part 2',
        label: 'assistant',
        turnCompleted: true,
      }),
    ]);

    expect(items.map((item) => item.type)).toEqual(['work_group', 'message', 'message']);
  });

  it('keeps delivery prose outside the work fold even before a trailing side-effect tool', () => {
    const brief = `本轮 7 条有活动。${'逐条核对了改动落在哪些产品面。'.repeat(50)}`;
    expect(brief.length).toBeGreaterThanOrEqual(600);

    const items = buildMessageRenderItems([
      message({ kind: 'user', source: source('user', 'brief me', 1), body: 'brief me', label: 'user' }),
      message({
        kind: 'tool',
        source: source('diff', { toolName: 'Bash', input: { command: 'gh pr diff' } }, 2),
        body: 'Bash(gh pr diff)',
        label: 'Bash',
      }),
      message({ kind: 'assistant', source: source('brief', brief, 3), body: brief, label: 'assistant' }),
      message({
        kind: 'tool',
        source: source('notify', { toolName: 'schedule_notify_current_run', input: {} }, 4),
        body: 'schedule_notify_current_run()',
        label: 'schedule_notify_current_run',
      }),
      message({
        kind: 'assistant',
        source: source('wrap', 'notified', 5),
        body: '本轮有 3 条需要你决策,已触发通知。',
        label: 'assistant',
        turnCompleted: true,
      }),
    ]);

    expect(items.map((item) => item.type)).toEqual([
      'message',
      'work_group',
      'message',
      'work_group',
      'message',
    ]);
    expect(expectType(items[2], 'message').message.key).toBe('brief');
    expect(expectType(items[4], 'message').message.key).toBe('wrap');
  });

  it('still folds short progress narration that precedes a trailing side-effect tool', () => {
    const items = buildMessageRenderItems([
      message({ kind: 'user', source: source('user', 'brief me', 1), body: 'brief me', label: 'user' }),
      message({
        kind: 'tool',
        source: source('diff', { toolName: 'Bash', input: { command: 'gh pr diff' } }, 2),
        body: 'Bash(gh pr diff)',
        label: 'Bash',
      }),
      message({
        kind: 'assistant',
        source: source('narration', 'reading', 3),
        body: '读完了,现在写简报。',
        label: 'assistant',
      }),
      message({
        kind: 'tool',
        source: source('notify', { toolName: 'schedule_notify_current_run', input: {} }, 4),
        body: 'schedule_notify_current_run()',
        label: 'schedule_notify_current_run',
      }),
      message({
        kind: 'assistant',
        source: source('wrap', 'notified', 5),
        body: '本轮有 3 条需要你决策,已触发通知。',
        label: 'assistant',
        turnCompleted: true,
      }),
    ]);

    expect(items.map((item) => item.type)).toEqual(['message', 'work_group', 'message']);
    expect(expectType(items[2], 'message').message.key).toBe('wrap');
  });

  it('surfaces tool result media as a standalone tool_media item that stays outside the work fold', () => {
    const items = buildMessageRenderItems([
      message({ kind: 'user', source: source('user', 'draw it', 1), body: 'draw it', label: 'user' }),
      message({
        kind: 'tool',
        source: source('gen-1', { toolName: 'image_generate', input: { prompt: 'cat' } }, 2),
        label: 'image_generate',
        body: 'image_generate(cat)',
        media: [{ kind: 'image', url: 'xdt-image://lizi-art-media-images/a.png' }],
      }),
      message({
        kind: 'tool',
        source: source('gen-2', { toolName: 'image_edit', input: {} }, 3),
        label: 'image_edit',
        body: 'image_edit()',
        media: [
          { kind: 'image', url: 'xdt-image://lizi-art-media-images/a.png' },
          { kind: 'video', url: 'xdt-video://lizi-art-media-videos/v.mp4' },
        ],
      }),
      message({
        kind: 'assistant',
        source: source('final', 'done', 8),
        body: 'done',
        label: 'assistant',
      }),
    ]);

    expect(items.map((item) => item.type)).toEqual(['message', 'work_group', 'tool_media', 'message']);
    const media = expectType(items[2], 'tool_media');
    expect(media.key).toBe('media-gen-1');
    expect(media.tools.map((tool) => tool.source.clientId)).toEqual(['gen-1', 'gen-2']);
  });

  it('moves turn-end plugin cards after the reply, before the next user message', () => {
    const turn = (id: string, at0: number) => [
      message({ kind: 'user', source: source(`${id}-user`, 'go', at0), body: 'go', label: 'user' }),
      message({ kind: 'tool', source: source(`${id}-pr`, { toolName: 'ghost_call', input: {} }, at0 + 1), label: 'ghost_call', body: '',
        cardIds: [`${id}-card`, `${id}-other`], turnEndCardIds: [`${id}-card`] }),
      message({ kind: 'assistant', source: source(`${id}-reply`, 'done', at0 + 2), body: 'done', label: 'assistant' }),
    ];
    const items = buildMessageRenderItems([...turn('a', 1), ...turn('b', 10)]);
    const cards = (item: MessageRenderItem<FixtureMessage>) =>
      item.type === 'tool_media' ? item.tools.flatMap((tool) => tool.cardIds ?? []) : [];
    expect(items.map((item) => [item.type, ...cards(item)])).toEqual([
      ['message'], ['work_group'], ['tool_media', 'a-other'], ['message'], ['tool_media', 'a-card'],
      ['message'], ['work_group'], ['tool_media', 'b-other'], ['message'], ['tool_media', 'b-card'],
    ]);
  });

  it('does not emit tool_media when tools carry no media or only empty urls', () => {
    const items = buildMessageRenderItems([
      message({
        kind: 'tool',
        source: source('read-1', { toolName: 'Read', input: { file_path: '/repo/a.ts' } }, 1),
        label: 'Read',
        body: 'Read(/repo/a.ts)',
        media: [],
      }),
      message({
        kind: 'tool',
        source: source('gen-1', { toolName: 'image_generate', input: {} }, 2),
        label: 'image_generate',
        body: 'image_generate()',
        media: [{ kind: 'image', url: '' }],
      }),
      message({
        kind: 'assistant',
        source: source('final', 'done', 5),
        body: 'done',
        label: 'assistant',
      }),
    ]);

    expect(items.map((item) => item.type)).toEqual(['work_group', 'message']);
  });

  it('dedupes tool media by url preserving order and dropping empty urls', () => {
    expect(dedupeToolMediaByUrl([
      { kind: 'image', url: 'xdt-image://a.png', title: 'first' },
      { kind: 'image', url: '' },
      { kind: 'image', url: 'xdt-image://a.png', title: 'dup' },
      { kind: 'video', url: 'xdt-video://v.mp4' },
    ])).toEqual([
      { kind: 'image', url: 'xdt-image://a.png', title: 'first' },
      { kind: 'video', url: 'xdt-video://v.mp4' },
    ]);
  });

  it('keeps unfinished trailing work visible before the final answer exists', () => {
    const items = buildMessageRenderItems([
      message({ kind: 'user', source: source('user', 'start', 1), body: 'start', label: 'user' }),
      message({
        kind: 'thinking',
        source: source('thinking', { text: 'checking', durationMs: 0, isRedacted: false }, 2),
        body: 'checking',
        label: 'thinking',
      }),
      message({
        kind: 'tool',
        source: source('bash-1', { toolName: 'Bash', input: { command: 'pnpm test' } }, 3),
        label: 'Bash',
        body: 'Bash(pnpm test)',
      }),
    ]);

    expect(items.map((item) => item.type)).toEqual(['message', 'work_group']);
    const group = expectType(items[1], 'work_group');
    expect(group.children.map((child) => child.type)).toEqual(['thinking', 'tool_group']);
    expect(group.isStreaming).toBe(false);
  });

  it('keeps active streaming turn work visible until the turn ends', () => {
    const messages = [
      message({ kind: 'user', source: source('user', 'start', 1), body: 'start', label: 'user' }),
      message({
        kind: 'thinking',
        source: source('thinking', { text: 'checking', durationMs: 0, isRedacted: false }, 2),
        body: 'checking',
        label: 'thinking',
      }),
      message({
        kind: 'tool',
        source: source('bash-1', { toolName: 'Bash', input: { command: 'pnpm test' } }, 3),
        label: 'Bash',
        body: 'Bash(pnpm test)',
      }),
      message({
        kind: 'assistant',
        source: source('answer', 'partial answer', 4),
        body: 'partial answer',
        label: 'assistant',
        isStreaming: true,
      }),
    ];

    const streamingItems = buildMessageRenderItems(messages, { isSessionStreaming: true });
    expect(streamingItems.map((item) => item.type)).toEqual(['message', 'work_group', 'message']);
    const activeGroup = expectType(streamingItems[1], 'work_group');
    expect(activeGroup.children.map((child) => child.type)).toEqual(['thinking', 'tool_group']);
    expect(activeGroup.isStreaming).toBe(false);

    const completedItems = buildMessageRenderItems(
      messages.map((item) => item.kind === 'assistant' ? { ...item, isStreaming: false } : item),
      { isSessionStreaming: false },
    );
    expect(completedItems.map((item) => item.type)).toEqual(['message', 'work_group', 'message']);
  });

  it.each([
    { toolName: 'Task', acpKind: 'think' },
    { toolName: 'Agent', acpLocations: [] },
    { toolName: 'Task', acpKind: 'think', mcpToolName: 'mcp:tools:check' },
  ])('only promotes ACP $toolName to a subagent when linked to an update', (content) => {
    const call = source('call', content, 1);
    call.toolUseId = 't1';
    const tool = message({ kind: 'tool', source: call, secondaryBody: 'result' });
    const ordinary = buildMessageRenderItems([tool]);
    expect(expectType(ordinary[0], 'work_group').children).toMatchObject([
      { type: 'tool_group', tools: [{ secondaryBody: 'result' }] },
    ]);
    const update = { taskId: 'child', provider: 'acp', status: 'completed' } as const;
    const linked = buildMessageRenderItems([tool], {}, new Map([['t1', update]]));
    expect(expectType(linked[0], 'work_group').children).toMatchObject([{ type: 'agent_task', update }]);
  });

  it('renders a Task tool-call as an agent_task card linked to its live update by toolUseId', () => {
    const toolCall = source('task-tool', { toolName: 'Task', input: { description: 'Audit mobile parity', prompt: 'go' } }, 1);
    toolCall.toolUseId = 'tu-1';
    const taskUpdates = new Map<string, AgentTaskUpdate>([
      ['tu-1', {
        provider: 'claude-code',
        taskId: 'task-xyz',
        parentToolUseId: 'tu-1',
        status: 'completed',
        summary: 'Done auditing',
        usage: { totalTokens: 1200, toolUses: 3 },
      }],
    ]);

    const items = buildMessageRenderItems(
      [message({ kind: 'tool', source: toolCall, label: 'Task', body: 'Task(...)' })],
      {},
      taskUpdates,
    );

    expect(items.map((item) => item.type)).toEqual(['work_group']);
    const task = expectType(expectType(items[0], 'work_group').children[0], 'agent_task');
    expect(task.toolCall?.source.id).toBe('task-tool');
    expect(task.update?.status).toBe('completed');
    expect(task.update?.summary).toBe('Done auditing');
  });

  it('renders an orphan agent_task update only while the session is streaming', () => {
    const taskUpdates = new Map<string, AgentTaskUpdate>([
      ['orphan-task', {
        provider: 'codex',
        taskId: 'orphan-task',
        status: 'running',
        title: 'Background collab agent',
      }],
    ]);

    const items = buildMessageRenderItems([], { isSessionStreaming: true }, taskUpdates);

    expect(items.map((item) => item.type)).toEqual(['agent_task']);
    const task = expectType(items[0], 'agent_task');
    expect(task.toolCall).toBeUndefined();
    expect(task.update?.title).toBe('Background collab agent');
  });

  it('suppresses orphan agent_task updates when the session is idle (stale leftovers)', () => {
    const taskUpdates = new Map<string, AgentTaskUpdate>([
      ['orphan-task', {
        provider: 'codex',
        taskId: 'orphan-task',
        status: 'running',
        title: 'Background collab agent',
      }],
    ]);

    expect(buildMessageRenderItems([], {}, taskUpdates)).toEqual([]);
    expect(buildMessageRenderItems([], { isSessionStreaming: false }, taskUpdates)).toEqual([]);
  });

  it('gates the orphan sweep on renderOrphanTaskUpdates when it is narrower than isSessionStreaming', () => {
    const taskUpdates = new Map<string, AgentTaskUpdate>([
      ['orphan-task', {
        provider: 'codex',
        taskId: 'orphan-task',
        status: 'running',
        title: 'Background collab agent',
      }],
    ]);

    expect(buildMessageRenderItems(
      [],
      { isSessionStreaming: true, renderOrphanTaskUpdates: false },
      taskUpdates,
    )).toEqual([]);
    expect(buildMessageRenderItems(
      [],
      { isSessionStreaming: false, renderOrphanTaskUpdates: true },
      taskUpdates,
    ).map((item) => item.type)).toEqual(['agent_task']);
  });

  it('still links a live update to its inline Task card when the session is idle', () => {
    const toolCall = source('task-tool-idle', { toolName: 'Task', input: { description: 'Audit', prompt: 'go' } }, 1);
    toolCall.toolUseId = 'tu-idle';
    const taskUpdates = new Map<string, AgentTaskUpdate>([
      ['tu-idle', {
        provider: 'claude-code',
        taskId: 'task-idle',
        parentToolUseId: 'tu-idle',
        status: 'completed',
        usage: { totalTokens: 500 },
      }],
    ]);

    const items = buildMessageRenderItems(
      [message({ kind: 'tool', source: toolCall, label: 'Task', body: 'Task(...)' })],
      { isSessionStreaming: false },
      taskUpdates,
    );

    expect(items.map((item) => item.type)).toEqual(['work_group']);
    const task = expectType(expectType(items[0], 'work_group').children[0], 'agent_task');
    expect(task.update?.usage?.totalTokens).toBe(500);
  });

  it('folds finished phases while running, keeping the current narration and group open, then completes under the same key', () => {
    const messages = [
      message({ kind: 'user', source: source('user', 'start', 1), body: 'start', label: 'user' }),
      message({
        kind: 'thinking',
        source: source('thinking-1', { text: 'first thought' }, 2),
        body: 'first thought',
        label: 'thinking',
      }),
      message({
        kind: 'tool',
        source: source('read-1', { toolName: 'Read', input: { file_path: '/repo/a.ts' } }, 3),
        body: 'Read(/repo/a.ts)',
        label: 'Read',
      }),
      message({ kind: 'assistant', source: source('progress-1', 'Found A.', 4), body: 'Found A.', label: 'assistant' }),
      message({
        kind: 'tool',
        source: source('grep-1', { toolName: 'Grep', input: { pattern: 'TODO' } }, 5),
        body: 'Grep(TODO)',
        label: 'Grep',
      }),
      message({ kind: 'assistant', source: source('progress-2', 'Checking tests.', 6), body: 'Checking tests.', label: 'assistant' }),
      message({
        kind: 'tool',
        source: source('bash-1', { toolName: 'Bash', input: { command: 'pnpm test' } }, 7),
        body: 'Bash(pnpm test)',
        label: 'Bash',
      }),
    ];

    const active = buildMessageRenderItems(messages, { isSessionStreaming: true });
    expect(active.map((item) => item.type)).toEqual(['message', 'work_group']);
    const fold = expectType(active[1], 'work_group');
    expect(fold).toMatchObject({ key: 'work-summary-thinking-1', isStreaming: true, openTail: 2, startedAtMs: Date.parse(at(1)) });
    expect(fold.children.map((child) => child.type)).toEqual(['work_group', 'message', 'work_group', 'message', 'work_group']);
    expect(fold.children.map((child) => child.type === 'work_group' && child.isStreaming)).toEqual([false, false, false, false, true]);

    const answering = buildMessageRenderItems([
      ...messages,
      message({ kind: 'assistant', source: source('final', 'Done.', 9), body: 'Done.', label: 'assistant', isStreaming: true }),
    ], { isSessionStreaming: true });
    expect(answering.map((item) => item.type)).toEqual(['message', 'work_group', 'message']);
    expect(expectType(answering[1], 'work_group')).toMatchObject({ key: fold.key, isStreaming: true, openTail: 0 });

    const stopped = buildMessageRenderItems(messages);
    expect(stopped.map((item) => item.type)).toEqual(['message', 'work_group']);
    expect(expectType(stopped[1], 'work_group')).toMatchObject({ key: fold.key, isStreaming: false, openTail: 2 });

    const completed = buildMessageRenderItems([
      ...messages,
      message({ kind: 'assistant', source: source('final', 'Done.', 9), body: 'Done.', label: 'assistant' }),
    ]);
    expect(completed.map((item) => item.type)).toEqual(['message', 'work_group', 'message']);
    const summary = expectType(completed[1], 'work_group');
    expect(summary.key).toBe(fold.key);
    expect(summary.openTail).toBeUndefined();
    expect(summary.children.map((child) => child.type)).toEqual([
      'work_group',
      'message',
      'work_group',
      'message',
      'work_group',
    ]);
    expect(summary.children.filter((child) => child.type === 'work_group')).toHaveLength(3);
  });

  it('flags hasRunningTools on an active-turn collapsed work group only while a tool has toolSettled=false', () => {
    const at = (seconds: number) => new Date(Date.UTC(2026, 5, 24, 0, 0, seconds)).toISOString();
    const mkToolMsg = (id: string, toolSettled: boolean, sec: number) => message({
      kind: 'tool',
      toolSettled,
      ...(toolSettled ? { secondaryBody: 'ok' } : {}),
      source: {
        id,
        clientId: id,
        role: 'tool_use',
        toolUseId: `tu-${id}`,
        content: { toolName: 'Bash', input: { command: id } },
        createdAt: at(sec),
      },
      body: `Bash(${id})`,
      label: 'Bash',
    });
    const rows = [
      message({ kind: 'user', source: { id: 'u1', clientId: 'u1', role: 'user', content: 'check', createdAt: at(0) }, body: 'check', label: 'user' }),
      mkToolMsg('done-1', true, 1),
      mkToolMsg('bg-1', false, 2),
      message({ kind: 'assistant', source: { id: 'a1', clientId: 'a1', role: 'assistant', content: 'Answer.', createdAt: at(5) }, body: 'Answer.', label: 'assistant', isStreaming: true }),
    ];

    const streaming = buildMessageRenderItems(rows, { isSessionStreaming: true });
    const group = expectType(streaming[1], 'work_group');
    expect(group.isStreaming).toBe(false);
    expect(group.hasRunningTools).toBe(true);

    const idle = buildMessageRenderItems(rows, { isSessionStreaming: false });
    expect(expectType(idle[1], 'work_group').hasRunningTools).toBeUndefined();

    const settled = buildMessageRenderItems(
      [rows[0], rows[1], mkToolMsg('bg-1', true, 2), rows[3]],
      { isSessionStreaming: true },
    );
    expect(expectType(settled[1], 'work_group').hasRunningTools).toBeUndefined();
  });

  it.each([
    {
      name: 'a single phase keeps its own group',
      rows: ['assistant:Looking.', 'tool:Bash'],
      expected: ['message', 'message', 'work_group'],
    },
    {
      name: 'delivery prose stays outside and splits the fold',
      rows: ['tool:Read', `assistant:${'Report line. '.repeat(60)}`, 'tool:Grep', 'assistant:Next.', 'tool:Bash'],
      expected: ['message', 'work_group', 'message', 'summary'],
    },
    {
      name: 'a steer stays outside the fold',
      rows: ['tool:Read', 'assistant:Found.', 'tool:Grep', 'steer:also check docs', 'assistant:Ok.', 'tool:Bash'],
      expected: ['message', 'summary', 'message', 'message', 'work_group'],
    },
    {
      name: 'tool media stays outside the fold',
      rows: ['tool:Read', 'assistant:Found.', 'media:Draw', 'assistant:Now tests.', 'tool:Bash', 'assistant:Last.', 'tool:Grep'],
      expected: ['message', 'summary', 'tool_media', 'summary'],
    },
  ])('$name', ({ rows, expected }) => {
    const messages = [message({ kind: 'user', source: source('user', 'go', 1), body: 'go', label: 'user' })];
    rows.forEach((row, index) => {
      const [kind, text] = row.split(/:(.*)/s);
      const id = `row-${index}`;
      const seconds = index + 2;
      if (kind === 'thinking') {
        messages.push(message({ kind: 'thinking', source: source(id, { text }, seconds), body: text, label: 'thinking' }));
      } else if (kind === 'assistant') {
        messages.push(message({ kind: 'assistant', source: source(id, text, seconds), body: text, label: 'assistant' }));
      } else if (kind === 'steer') {
        messages.push(message({ kind: 'user', source: { ...source(id, text, seconds), role: 'user', delivery: 'steer' }, body: text, label: 'user' }));
      } else {
        messages.push(message({
          kind: 'tool',
          source: source(id, { toolName: text, input: {} }, seconds),
          body: text,
          label: text,
          ...(kind === 'media' ? { media: [{ kind: 'image', url: `${id}.png` }] } : {}),
        }));
      }
    });
    const items = buildMessageRenderItems(messages, { isSessionStreaming: true });
    expect(items.map((item) => item.type === 'work_group' && item.key.startsWith('work-summary-') ? 'summary' : item.type))
      .toEqual(expected);
  });

  it('marks only the tail work group as streaming when steer rows split a running turn without assistant text', () => {
    const steer = (id: string, text: string, seconds: number) => message({
      kind: 'user',
      source: { ...source(id, text, seconds), role: 'user', delivery: 'steer' },
      body: text,
      label: 'user',
    });
    const items = buildMessageRenderItems([
      message({ kind: 'user', source: source('user', 'go', 1), body: 'go', label: 'user' }),
      message({ kind: 'tool', source: source('read', { toolName: 'Read', input: {} }, 2), body: 'Read', label: 'Read' }),
      steer('steer-1', '补充一', 3),
      message({ kind: 'tool', source: source('grep', { toolName: 'Grep', input: {} }, 4), body: 'Grep', label: 'Grep' }),
      steer('steer-2', '补充二', 5),
      message({ kind: 'tool', source: source('bash', { toolName: 'Bash', input: {} }, 6), body: 'Bash', label: 'Bash' }),
    ], { isSessionStreaming: true });
    const groups = items.filter((item) => item.type === 'work_group');
    expect(groups.map((group) => group.isStreaming)).toEqual([false, false, true]);
  });

  it('uses a compact system card as an idempotent activity boundary inside a running turn', () => {
    const items = buildMessageRenderItems([
      message({ kind: 'user', source: source('user', 'start', 1), body: 'start', label: 'user' }),
      message({
        kind: 'thinking',
        source: source('before-compact', { text: 'before compact' }, 2),
        body: 'before compact',
        label: 'thinking',
      }),
      message({
        kind: 'system',
        source: source('compact-boundary', { boundaryId: 'boundary-1' }, 3),
        body: '',
        label: 'system:compact',
      }),
      message({
        kind: 'thinking',
        source: source('after-compact', { text: 'after compact' }, 4),
        body: 'after compact',
        label: 'thinking',
      }),
    ], { isSessionStreaming: true });

    expect(items.map((item) => item.type)).toEqual(['message', 'work_group', 'message', 'work_group']);
    expect(expectType(items[1], 'work_group').isStreaming).toBe(false);
    expect(expectType(items[3], 'work_group').isStreaming).toBe(true);
  });

  it('keeps a running agent_task flat as a visible anchor instead of folding it into the work group', () => {
    const toolCall = source('task-running', { toolName: 'Task', input: { description: 'Long audit', prompt: 'go' } }, 3);
    toolCall.toolUseId = 'tu-running';
    const taskUpdates = new Map<string, AgentTaskUpdate>([
      ['tu-running', {
        provider: 'claude-code',
        taskId: 'task-running',
        parentToolUseId: 'tu-running',
        status: 'running',
      }],
    ]);

    const items = buildMessageRenderItems([
      message({ kind: 'user', source: source('user', 'start', 1), body: 'start', label: 'user' }),
      message({
        kind: 'thinking',
        source: source('thinking', { text: 'planning', durationMs: 800, isRedacted: false }, 2),
        body: 'planning',
        label: 'thinking',
      }),
      message({ kind: 'tool', source: toolCall, label: 'Task', body: 'Task(...)' }),
      message({ kind: 'assistant', source: source('final', 'kicked off', 5), body: 'kicked off', label: 'assistant' }),
    ], {}, taskUpdates);

    expect(items.map((item) => item.type)).toEqual(['message', 'work_group', 'agent_task', 'message']);
    expect(expectType(items[1], 'work_group').children.map((child) => child.type)).toEqual(['thinking']);
  });

  it('folds a finished agent_task into the work group (update status or paired result both count)', () => {
    const build = (patch: {
      update?: AgentTaskUpdate;
      secondaryBody?: string;
    }) => {
      const toolCall = source('task-done', { toolName: 'Task', input: { description: 'Audit', prompt: 'go' } }, 3);
      toolCall.toolUseId = 'tu-done';
      const taskUpdates = patch.update
        ? new Map<string, AgentTaskUpdate>([['tu-done', patch.update]])
        : undefined;
      return buildMessageRenderItems([
        message({ kind: 'user', source: source('user', 'start', 1), body: 'start', label: 'user' }),
        message({
          kind: 'tool',
          source: toolCall,
          label: 'Task',
          body: 'Task(...)',
          secondaryBody: patch.secondaryBody,
        }),
        message({ kind: 'assistant', source: source('final', 'done', 5), body: 'done', label: 'assistant' }),
      ], {}, taskUpdates);
    };

    const byUpdate = build({
      update: {
        provider: 'claude-code',
        taskId: 'task-done',
        parentToolUseId: 'tu-done',
        status: 'completed',
      },
    });
    expect(byUpdate.map((item) => item.type)).toEqual(['message', 'work_group', 'message']);
    expect(expectType(byUpdate[1], 'work_group').children.map((child) => child.type)).toEqual(['agent_task']);

    const byResult = build({ secondaryBody: 'sub agent final report' });
    expect(byResult.map((item) => item.type)).toEqual(['message', 'work_group', 'message']);

    const stillRunning = build({});
    expect(stillRunning.map((item) => item.type)).toEqual(['message', 'agent_task', 'message']);
  });

  it('formats work durations with the desktop convention', () => {
    expect(formatDuration(400)).toBe('1s');
    expect(formatDuration(65_000)).toBe('1m 5s');
    expect(formatDuration(120_000)).toBe('2m');
  });

  it.each([
    [3_599_000, '59m 59s'],
    [3_599_600, '1h 0m'],
    [3_661_000, '1h 1m'],
    [77_516_000, '21h 31m'],
    [86_399_000, '23h 59m'],
    [86_399_600, '1d 0h 0m'],
    [86_700_000, '1d 0h 5m'],
    [183_845_000, '2d 3h 4m'],
  ])('keeps long work durations readable (%i ms)', (ms, expected) => {
    expect(formatDuration(ms)).toBe(expected);
  });

  it('preserves zero and padded remainder for live counters', () => {
    const options = { minimumSeconds: 0, alwaysShowRemainder: true, padRemainder: true };
    expect(formatDuration(0, options)).toBe('0s');
    expect(formatDuration(60_000, options)).toBe('1m 00s');
    expect(formatDuration(7_509_000, options)).toBe('2h 05m');
    expect(formatDuration(86_400_000, options)).toBe('1d 00h 00m');
  });
});

function expectType<TType extends MessageRenderItem<FixtureMessage>['type']>(
  item: MessageRenderItem<FixtureMessage>,
  type: TType,
): Extract<MessageRenderItem<FixtureMessage>, { type: TType }> {
  expect(item.type).toBe(type);
  return item as Extract<MessageRenderItem<FixtureMessage>, { type: TType }>;
}

function tool(
  clientId: string,
  toolName: string,
  toolInput: unknown,
  toolUseId = clientId,
): MessageRenderSourceMessageLike {
  return {
    role: 'tool_use',
    clientId,
    toolName,
    toolInput,
    toolUseId,
    createdAt: `2026-01-01T00:00:0${clientId.length % 10}.000Z`,
  };
}

function result(toolUseId: string, content: string): MessageRenderSourceMessageLike {
  return {
    role: 'tool_result',
    clientId: `result-${toolUseId}`,
    toolUseId,
    content,
    createdAt: '2026-01-01T00:00:09.000Z',
  };
}

function normalized(
  source: MessageRenderSourceMessageLike,
  kind: MessageRenderNormalizedMessage['kind'] = 'tool',
): MessageRenderNormalizedMessage {
  return {
    key: source.clientId ?? 'unknown',
    source,
    kind,
    label: '',
    body: typeof source.content === 'string' ? source.content : '',
    createdAt: source.createdAt ?? '2026-01-01T00:00:00.000Z',
  };
}

describe('message render todo grouping', () => {
  it('groups TodoWrite updates into one visible todo card until all items complete', () => {
    const first = tool('todo1', 'TodoWrite', {
      todos: [
        { content: 'Read code', status: 'in_progress' },
        { content: 'Patch renderer', status: 'pending' },
      ],
    });
    const second = tool('todo2', 'TodoWrite', {
      todos: [
        { content: 'Read code', status: 'completed' },
        { content: 'Patch renderer', status: 'completed' },
      ],
    });

    const insertions = findMessageTodoInsertions([first, second]);

    expect([...insertions.keys()]).toEqual([1]);
    expect(insertions.get(1)).toMatchObject({
      key: 'todo-todo1',
      source: 'todo',
      todos: [
        { content: 'Read code', status: 'completed' },
        { content: 'Patch renderer', status: 'completed' },
      ],
    });
  });

  it('starts a new TodoWrite card after the previous batch is completed', () => {
    const done = tool('todo1', 'TodoWrite', {
      todos: [{ content: 'Old task', status: 'completed' }],
    });
    const next = tool('todo2', 'TodoWrite', {
      todos: [{ content: 'New task', status: 'pending' }],
    });

    const insertions = findMessageTodoInsertions([done, next]);

    expect([...insertions.values()].map((item) => item.key)).toEqual(['todo-todo1', 'todo-todo2']);
  });

  it('findLatestMessageTodoInsertion picks the most recently updated plan session across sources', () => {
    const codex = tool('plan1', 'update_plan', {
      plan: [{ step: 'Check desktop', status: 'in_progress' }],
    });
    const create = tool('task1', 'TaskCreate', { subject: 'Collect logs' }, 'create-1');

    const latest = findLatestMessageTodoInsertion([
      codex,
      create,
      result('create-1', 'Task #abc created successfully: Collect logs'),
    ]);

    expect(latest).toMatchObject({ key: 'todo-task1', source: 'task' });
  });

  it('findLatestMessageTodoInsertion returns the merged session snapshot with the FIRST call key', () => {
    const first = tool('todo1', 'TodoWrite', {
      todos: [{ content: 'Read code', status: 'in_progress' }],
    });
    const second = tool('todo2', 'TodoWrite', {
      todos: [{ content: 'Read code', status: 'completed' }],
    });

    expect(findLatestMessageTodoInsertion([first, second])).toMatchObject({
      key: 'todo-todo1',
      todos: [{ content: 'Read code', status: 'completed' }],
    });
  });

  it('findLatestMessageTodoInsertion returns null when the conversation has no plan calls', () => {
    expect(findLatestMessageTodoInsertion([tool('t1', 'Bash', {})])).toBeNull();
  });

  it('a terminal seal ends the plan session even when steps were left open', () => {
    const sealedOpen = {
      ...tool('plan1', 'update_plan', {
        plan: [{ step: 'Ship', status: 'in_progress' }],
      }),
      terminalPlanSnapshot: true,
      terminalPlanAtMs: 1_700_000_000_000,
    };
    const nextTurnPlan = tool('plan2', 'update_plan', {
      plan: [{ step: 'New task', status: 'in_progress' }],
    });

    expect(findLatestMessageTodoInsertion([sealedOpen, nextTurnPlan])).toMatchObject({
      key: 'todo-plan2',
      todos: [{ content: 'New task', status: 'in_progress' }],
    });
    const sealedInContent = {
      ...tool('plan3', 'update_plan', { plan: [{ step: 'Ship', status: 'in_progress' }] }),
      content: {
        toolUseId: 'plan3',
        toolName: 'update_plan',
        input: { plan: [{ step: 'Ship', status: 'in_progress' }] },
        terminalPlanSnapshot: true,
        terminalPlanAtMs: 1_700_000_000_000,
      },
    };
    const latest = findLatestMessageTodoInsertion([sealedInContent, nextTurnPlan]);
    expect(latest).toMatchObject({ key: 'todo-plan2' });
    expect(
      findLatestMessageTodoInsertion([sealedInContent]),
    ).toMatchObject({ sealed: true, sealedAtMs: 1_700_000_000_000 });
  });

  it('findLatestMessageTodoInsertion marks a plan whose turn failed as turnFailed', () => {
    const failedPlan = {
      ...tool('plan1', 'update_plan', {
        plan: [{ step: 'Ship it', status: 'completed' }],
      }),
      turnCompleted: false,
    };

    expect(findLatestMessageTodoInsertion([failedPlan])).toMatchObject({
      source: 'codex',
      turnFailed: true,
    });
    expect(
      findLatestMessageTodoInsertion([
        tool('plan2', 'update_plan', { plan: [{ step: 'Ship it', status: 'completed' }] }),
      ]),
    ).not.toHaveProperty('turnFailed');
  });

  describe('plan ownership boundaries', () => {
    it('treats a bare legacy transcript parentUuid as top-level, not subagent', () => {
      const legacyTopLevelPlan: MessageRenderSourceMessageLike = {
        ...tool('todo-legacy', 'TodoWrite', {
          todos: [
            { content: 'Legacy step', status: 'in_progress' },
            { content: 'Legacy follow-up', status: 'pending' },
          ],
        }),
        agentMeta: { parentUuid: '4f1c9a7e-3b2d-4c8a-9e5f-1a2b3c4d5e6f' },
      };

      expect(findLatestMessageTodoInsertion([legacyTopLevelPlan])).toMatchObject({
        key: 'todo-todo-legacy',
        todos: [
          { content: 'Legacy step', status: 'in_progress' },
          { content: 'Legacy follow-up', status: 'pending' },
        ],
      });

      const realSubagentPlan: MessageRenderSourceMessageLike = {
        ...tool('todo-sub2', 'TodoWrite', {
          todos: [
            { content: 'Subagent step', status: 'in_progress' },
            { content: 'Subagent follow-up', status: 'pending' },
          ],
        }),
        agentMeta: { parentUuid: 'toolu_01ABCDEF' },
      };
      expect(findLatestMessageTodoInsertion([realSubagentPlan])).toBeNull();

      const compatSubagentPlan: MessageRenderSourceMessageLike = {
        ...tool('todo-sub3', 'TodoWrite', {
          todos: [
            { content: 'Compat subagent step', status: 'in_progress' },
            { content: 'Compat subagent follow-up', status: 'pending' },
          ],
        }),
        agentMeta: { parentUuid: 'Task_x1' },
      };
      expect(findLatestMessageTodoInsertion([compatSubagentPlan])).toBeNull();
    });

    it('exports the same tool-parent shape check that projection sites must use', () => {
      expect(isSubagentParentToolUseId('toolu_01ABCDEF')).toBe(true);
      expect(isSubagentParentToolUseId('call_abc123')).toBe(true);
      expect(isSubagentParentToolUseId('chatcmpl-tool-a1b2c3d4e5f60718')).toBe(true);
      expect(isSubagentParentToolUseId('chatcmpl-message-a1b2c3d4e5f60718')).toBe(false);
      expect(isSubagentParentToolUseId('4f1c9a7e-3b2d-4c8a-9e5f-1a2b3c4d5e6f')).toBe(false);
      expect(isSubagentParentToolUseId('preceding-user-uuid')).toBe(false);
      expect(isSubagentParentToolUseId('Task_1')).toBe(true);
      expect(isSubagentParentToolUseId('Task_x1')).toBe(true);
      expect(isSubagentParentToolUseId('Bash_xx210')).toBe(true);
      expect(isSubagentParentToolUseId('Bash_5_dup2')).toBe(true);
    });

    it('starts a new session when an ordinary user turn intervenes', () => {
      const staleTodo = tool('todo-old', 'TodoWrite', {
        todos: [
          { content: 'Old work', status: 'in_progress' },
          { content: 'Old follow-up', status: 'pending' },
        ],
      });
      const newUserTurn: MessageRenderSourceMessageLike = {
        role: 'user',
        clientId: 'user-2',
        content: '换个话题:帮我做另一件事',
        createdAt: at(5),
      };
      const freshTodo = tool('todo-new', 'TodoWrite', {
        todos: [{ content: 'New work', status: 'in_progress' }, { content: 'New follow-up', status: 'pending' }],
      });

      const latest = findLatestMessageTodoInsertion([staleTodo, newUserTurn, freshTodo]);
      expect(latest).toMatchObject({
        key: 'todo-todo-new',
        todos: [
          { content: 'New work', status: 'in_progress' },
          { content: 'New follow-up', status: 'pending' },
        ],
      });
    });

    it('does not let an old Task update carry later TaskCreate calls across a user boundary', () => {
      const staleTask = tool(
        'task-old',
        'TaskCreate',
        { subject: 'Old work' },
        'create-old',
      );
      const newUserTurn: MessageRenderSourceMessageLike = {
        role: 'user',
        clientId: 'user-task-boundary',
        content: '开始另一项工作',
        createdAt: at(5),
      };
      const staleProgress = tool(
        'task-old-progress',
        'TaskUpdate',
        { taskId: 'old', status: 'in_progress' },
        'update-old',
      );
      const freshTask = tool(
        'task-new',
        'TaskCreate',
        { subject: 'Current work' },
        'create-new',
      );

      const latest = findLatestMessageTodoInsertion([
        staleTask,
        result('create-old', 'Task #old created successfully: Old work'),
        newUserTurn,
        staleProgress,
        freshTask,
        result('create-new', 'Task #new created successfully: Current work'),
      ]);

      expect(latest).toMatchObject({
        key: 'todo-task-new',
        source: 'task',
        todos: [{ content: 'Current work', status: 'pending' }],
      });
    });

    it('does not cut a session at synthetic user rows (auto-resume / scheduler)', () => {
      const staleTodo = tool('todo-live', 'TodoWrite', {
        todos: [
          { content: 'Long work', status: 'in_progress' },
          { content: 'Long follow-up', status: 'pending' },
        ],
      });
      const autoResumeRow: MessageRenderSourceMessageLike = {
        role: 'user',
        clientId: 'auto-resume-1',
        content: '继续',
        createdAt: at(5),
        agentMeta: { autoResume: true },
      };
      const schedulerRow: MessageRenderSourceMessageLike = {
        role: 'user',
        clientId: 'sched-1',
        content: '定时任务触发',
        createdAt: at(6),
        agentMeta: { origin: { kind: 'scheduler', scheduleId: 's1', scheduleName: 'n' } },
      };
      const projectedSyntheticRow: MessageRenderSourceMessageLike = {
        role: 'user',
        clientId: 'projected-1',
        content: '',
        createdAt: at(7),
        isSyntheticTrigger: true,
      };
      const projectedSchedulerRow: MessageRenderSourceMessageLike = {
        role: 'user',
        clientId: 'projected-2',
        content: '定时活',
        createdAt: at(8),
        automationOrigin: { kind: 'scheduler', scheduleId: 's1' },
      };
      const subagentUserRow: MessageRenderSourceMessageLike = {
        role: 'user',
        clientId: 'sub-user-1',
        content: '子任务内部输入',
        createdAt: at(9),
        agentMeta: { parentUuid: 'toolu_parent_1' },
      };
      const steerUserRow: MessageRenderSourceMessageLike = {
        role: 'user',
        clientId: 'steer-1',
        content: '顺便把日志也看下',
        createdAt: at(10),
        delivery: 'steer',
      };
      const progress = tool('todo-live-2', 'TodoWrite', {
        todos: [
          { content: 'Long work', status: 'completed' },
          { content: 'Long follow-up', status: 'in_progress' },
        ],
      });

      expect(
        findLatestMessageTodoInsertion([
          staleTodo,
          autoResumeRow,
          schedulerRow,
          projectedSyntheticRow,
          projectedSchedulerRow,
          subagentUserRow,
          steerUserRow,
          progress,
        ]),
      ).toMatchObject({
        key: 'todo-todo-live',
        todos: [
          { content: 'Long work', status: 'completed' },
          { content: 'Long follow-up', status: 'in_progress' },
        ],
      });
    });

    it('keeps in-turn progress updates merged into one session (no user turn between)', () => {
      const first = tool('todo-a', 'TodoWrite', {
        todos: [{ content: 'Step', status: 'in_progress' }],
      });
      const second = tool('todo-b', 'TodoWrite', {
        todos: [{ content: 'Step', status: 'completed' }],
      });

      expect(findLatestMessageTodoInsertion([first, second])).toMatchObject({
        key: 'todo-todo-a',
        todos: [{ content: 'Step', status: 'completed' }],
      });
    });

    it.each([
      { parentToolUseId: 'agent-task-1' },
      { agentMeta: { parentUuid: 'chatcmpl-tool-a1b2c3d4e5f60718' } },
    ])('ignores subagent plan calls for the top-level pinned panel (%j)', (parent) => {
      const mainPlan = tool('plan-main', 'update_plan', {
        plan: [
          { step: 'Main step', status: 'in_progress' },
          { step: 'Main follow-up', status: 'pending' },
        ],
      });
      const subagentTodo: MessageRenderSourceMessageLike = {
        ...tool('todo-sub', 'TodoWrite', {
          todos: [
            { content: 'Subagent internal', status: 'in_progress' },
            { content: 'Subagent extra', status: 'pending' },
          ],
        }),
        ...parent,
      };

      expect(findLatestMessageTodoInsertion([mainPlan, subagentTodo])).toMatchObject({
        key: 'todo-plan-main',
        todos: [
          { content: 'Main step', status: 'in_progress' },
          { content: 'Main follow-up', status: 'pending' },
        ],
      });
    });

    it('does not merge Codex plans from different turns into one session', () => {
      const turn1Plan = tool('plan-t1', 'update_plan', {
        plan: [
          { step: 'Turn one work', status: 'in_progress' },
          { step: 'Turn one rest', status: 'pending' },
        ],
      }, 'plan:turn-1');
      const newUserTurn: MessageRenderSourceMessageLike = {
        role: 'user',
        clientId: 'user-3',
        content: '下一个任务',
        createdAt: at(6),
      };
      const turn2Plan = tool('plan-t2', 'update_plan', {
        plan: [
          { step: 'Turn two work', status: 'in_progress' },
          { step: 'Turn two rest', status: 'pending' },
        ],
      }, 'plan:turn-2');

      const latest = findLatestMessageTodoInsertion([turn1Plan, newUserTurn, turn2Plan]);
      expect(latest).toMatchObject({
        key: 'todo-plan-t2',
        todos: [
          { content: 'Turn two work', status: 'in_progress' },
          { content: 'Turn two rest', status: 'pending' },
        ],
      });
    });
  });

  it('does not infer completion from an ambiguous legacy Codex turn seal', () => {
    const plan = {
      ...tool('plan1', 'update_plan', {
        plan: [
          { step: 'Inspect', status: 'completed' },
          { step: 'Start dev', status: 'in_progress' },
        ],
      }),
      createdAt: at(1),
    };
    const completedBoundary: MessageRenderSourceMessageLike = {
      role: 'assistant',
      clientId: 'answer-1',
      content: 'Dev server is running.',
      createdAt: at(8),
      turnCompleted: true,
    };

    expect(findLatestMessageTodoInsertion([plan, completedBoundary])).toMatchObject({
      source: 'codex',
      createdAt: at(1),
      todos: [
        { content: 'Inspect', status: 'completed' },
        { content: 'Start dev', status: 'in_progress' },
      ],
    });
  });

  it('does not infer completion when an ambiguous legacy seal precedes the final plan update', () => {
    const completedBoundary: MessageRenderSourceMessageLike = {
      role: 'assistant',
      clientId: 'answer-1',
      content: 'The work is complete.',
      createdAt: at(7),
      turnCompleted: true,
    };
    const plan = {
      ...tool('plan1', 'update_plan', {
        plan: [{ step: 'Record the final state', status: 'in_progress' }],
      }),
      createdAt: at(8),
    };

    expect(findLatestMessageTodoInsertion([completedBoundary, plan])).toMatchObject({
      source: 'codex',
      createdAt: at(8),
      todos: [{ content: 'Record the final state', status: 'in_progress' }],
    });
  });

  it('findLatestMessageTodoInsertion treats empty plan updates as clearing the pinned plan', () => {
    const first = tool('todo1', 'TodoWrite', {
      todos: [{ content: 'Read code', status: 'in_progress' }],
    });
    const clearTodo = tool('todo2', 'TodoWrite', { todos: [] });
    const codex = tool('plan1', 'update_plan', {
      plan: [{ step: 'Run tests', status: 'in_progress' }],
    });
    const clearCodex = tool('plan2', 'update_plan', { plan: [] });
    const clearCodexObject = tool('plan3', 'update_plan', {});
    const clearCodexText = tool('plan4', 'update_plan', { text: '  \n  ' });

    expect(findLatestMessageTodoInsertion([first, clearTodo])).toBeNull();
    expect(findLatestMessageTodoInsertion([codex, clearCodex])).toBeNull();
    expect(findLatestMessageTodoInsertion([codex, clearCodexObject])).toBeNull();
    expect(findLatestMessageTodoInsertion([codex, clearCodexText])).toBeNull();
  });

  it('findLatestMessageTodoInsertion does not fall back to an older source when the latest Task update is unresolved', () => {
    const todo = tool('todo1', 'TodoWrite', {
      todos: [{ content: 'Old todo source', status: 'in_progress' }],
    });
    const update = tool('task2', 'TaskUpdate', { taskId: 'abc', status: 'completed' }, 'update-1');

    expect(findLatestMessageTodoInsertion([todo, update])).toBeNull();
  });

  it('keeps a Task update unresolved when the loaded window only contains a different task', () => {
    const visibleCreate = tool(
      'task4',
      'TaskCreate',
      { subject: 'Fix existing tests' },
      'create-4',
    );
    const olderTaskUpdate = tool(
      'task3-update',
      'TaskUpdate',
      { taskId: '3', status: 'completed' },
      'update-3',
    );

    expect(findLatestMessageTodoInsertion([
      visibleCreate,
      result('create-4', 'Task #4 created successfully: Fix existing tests'),
      olderTaskUpdate,
    ])).toBeNull();
  });

  it('keeps the Task window unresolved until every earlier updated task is reconstructed', () => {
    const missingOlderUpdate = tool(
      'task1-update',
      'TaskUpdate',
      { taskId: '1', status: 'completed' },
      'update-1',
    );
    const visibleTarget = tool(
      'task3',
      'TaskCreate',
      { subject: 'Run stress tests' },
      'create-3',
    );
    const visiblePending = tool(
      'task4',
      'TaskCreate',
      { subject: 'Fix existing tests' },
      'create-4',
    );
    const latestUpdate = tool(
      'task3-update',
      'TaskUpdate',
      { taskId: '3', status: 'completed' },
      'update-3',
    );

    expect(findLatestMessageTodoInsertion([
      visibleTarget,
      result('create-3', 'Task #3 created successfully: Run stress tests'),
      missingOlderUpdate,
      visiblePending,
      result('create-4', 'Task #4 created successfully: Fix existing tests'),
      latestUpdate,
    ])).toBeNull();
  });

  it('keeps a partial Task session unresolved while older messages may contain earlier creates', () => {
    const create = tool('task2', 'TaskCreate', { subject: 'Fix renderer' }, 'create-2');
    const update = tool(
      'task2-update',
      'TaskUpdate',
      { taskId: '2', status: 'in_progress' },
      'update-2',
    );
    const messages = [
      create,
      result('create-2', 'Task #2 created successfully: Fix renderer'),
      update,
    ];

    expect(getLatestMessageTodoState(messages, { taskHistoryMayBeIncomplete: true })).toMatchObject({
      insertion: null,
      isResolved: false,
    });
    expect(getLatestMessageTodoState(messages, { taskHistoryMayBeIncomplete: false })).toMatchObject({
      isResolved: true,
      insertion: {
        todos: [{ content: 'Fix renderer', status: 'in_progress' }],
      },
    });
  });

  it('resolves a new Task session after a real user boundary despite an older orphan update', () => {
    const orphanUpdate = tool(
      'old-task-update',
      'TaskUpdate',
      { taskId: 'old', status: 'in_progress' },
      'update-old',
    );
    const newUserTurn: MessageRenderSourceMessageLike = {
      role: 'user',
      clientId: 'user-2',
      content: 'Start a new plan',
    };
    const first = tool('new-task-1', 'TaskCreate', { subject: 'Inspect renderer' }, 'create-new-1');
    const second = tool('new-task-2', 'TaskCreate', { subject: 'Run tests' }, 'create-new-2');

    expect(getLatestMessageTodoState([
      orphanUpdate,
      newUserTurn,
      first,
      result('create-new-1', 'Task #new-1 created successfully: Inspect renderer'),
      second,
      result('create-new-2', 'Task #new-2 created successfully: Run tests'),
    ], { taskHistoryMayBeIncomplete: true })).toMatchObject({
      isResolved: true,
      insertion: {
        key: 'todo-new-task-1',
        todos: [
          { content: 'Inspect renderer', status: 'pending' },
          { content: 'Run tests', status: 'pending' },
        ],
      },
    });
  });

  it('checks partial Task cards at their own turn and keeps the raw index for the pinned plan', () => {
    const partial = [
      tool('first', 'TaskCreate', { subject: 'Investigate' }),
      result('first', 'Task #1 created successfully: Investigate'),
      tool('second', 'TaskCreate', { subject: 'Verify' }),
    ];
    const options = { taskHistoryMayBeIncomplete: true, keyPrefix: 'inline' };
    expect(findMessageTodoInsertions(partial, options).size).toBe(0);
    expect(getLatestMessageTodoState(partial, options)).toMatchObject({
      isResolved: false, insertion: null, latestInsertionIndex: 2,
    });
    const rows = [
      ...partial,
      { role: 'user', clientId: 'new-turn', content: 'Next task' },
      tool('next', 'TaskCreate', { subject: 'Review' }),
      tool('last', 'TaskCreate', { subject: 'Deliver' }),
      result('last', 'Task #4 created successfully: Deliver'),
      result('second', 'Task #2 created successfully: Verify'),
      result('next', 'Task #3 created successfully: Review'),
    ];
    expect([...findMessageTodoInsertions(rows, options).keys()]).toEqual([5]);
    expect(findMessageTodoInsertions(rows, options).get(5)?.key).toBe('inline-next');
    expect([...findMessageTodoInsertions(rows).keys()]).toEqual([2, 5]);
  });

  it('does not duplicate a card when a delayed tool result also carries a plan event', () => {
    const messages = [
      { role: 'user', clientId: 'start', content: 'Start' },
      tool('first', 'TaskCreate', { subject: 'Investigate' }),
      tool('second', 'TaskCreate', { subject: 'Verify' }),
      { role: 'user', clientId: 'next', content: 'Continue' },
      { ...result('first', 'Task #1 created successfully: Investigate'), toolName: 'TaskCreate' },
    ];
    const cards = findMessageTodoInsertions(messages, { taskHistoryMayBeIncomplete: true });
    expect([...cards.keys()]).toEqual([4]);
  });

  it('treats a visible real user row as the boundary of the first Task session in a paged window', () => {
    const newUserTurn: MessageRenderSourceMessageLike = {
      role: 'user',
      clientId: 'user-1',
      content: 'Start a plan',
    };
    const first = tool('task-1', 'TaskCreate', { subject: 'Inspect renderer' }, 'create-1');
    const second = tool('task-2', 'TaskCreate', { subject: 'Run tests' }, 'create-2');

    expect(getLatestMessageTodoState([
      newUserTurn,
      first,
      result('create-1', 'Task #1 created successfully: Inspect renderer'),
      second,
      result('create-2', 'Task #2 created successfully: Run tests'),
    ], { taskHistoryMayBeIncomplete: true })).toMatchObject({
      isResolved: true,
      insertion: {
        key: 'todo-task-1',
        todos: [
          { content: 'Inspect renderer', status: 'pending' },
          { content: 'Run tests', status: 'pending' },
        ],
      },
    });
  });

  it('keeps a first TaskGet unresolved when a visible user row does not prove the old plan is complete', () => {
    const newUserTurn: MessageRenderSourceMessageLike = {
      role: 'user',
      clientId: 'user-1',
      content: 'Continue the existing task',
    };
    const getExisting = tool('task-get', 'TaskGet', { taskId: 'old' }, 'get-old');

    expect(getLatestMessageTodoState([
      newUserTurn,
      getExisting,
      result('get-old', JSON.stringify({
        task: { id: 'old', subject: 'Inspect renderer', status: 'in_progress' },
      })),
    ], { taskHistoryMayBeIncomplete: true })).toMatchObject({
      insertion: null,
      isResolved: false,
    });
  });

  it('keeps a titleless TaskList unresolved until the missing task title is reconstructed', () => {
    const list = tool('task-list', 'TaskList', {}, 'list-1');
    const listResult = result('list-1', JSON.stringify({
      tasks: [
        { id: 'abc', status: 'completed' },
        { id: 'def', subject: 'Write summary', status: 'pending' },
      ],
    }));

    expect(getLatestMessageTodoState([list, listResult])).toMatchObject({
      insertion: null,
      isResolved: false,
    });

    const create = tool('task-create', 'TaskCreate', { subject: 'Collect logs' }, 'create-1');
    expect(getLatestMessageTodoState([
      create,
      result('create-1', 'Task #abc created successfully: Collect logs'),
      list,
      listResult,
    ])).toMatchObject({
      isResolved: true,
      insertion: {
        todos: [
          { content: 'Collect logs', status: 'completed' },
          { content: 'Write summary', status: 'pending' },
        ],
      },
    });
  });

  it('preserves a completed task title when a later TaskList repeats the same id', () => {
    const create = tool('task-create', 'TaskCreate', { subject: 'Collect logs' }, 'create-1');
    const complete = tool(
      'task-complete',
      'TaskUpdate',
      { taskId: 'abc', status: 'completed' },
      'update-1',
    );
    const list = tool('task-list', 'TaskList', {}, 'list-1');

    expect(findLatestMessageTodoInsertion([
      create,
      result('create-1', 'Task #abc created successfully: Collect logs'),
      complete,
      list,
      result('list-1', JSON.stringify({ tasks: [{ id: 'abc', status: 'completed' }] })),
    ])).toMatchObject({
      todos: [{ content: 'Collect logs', status: 'completed' }],
    });
  });

  it('does not let an orphan completed update block a later complete task session', () => {
    const orphanUpdate = tool(
      'old-task-update',
      'TaskUpdate',
      { taskId: 'old', status: 'completed' },
      'update-old',
    );
    const first = tool('new-task-1', 'TaskCreate', { subject: 'Inspect logs' }, 'create-new-1');
    const second = tool('new-task-2', 'TaskCreate', { subject: 'Fix renderer' }, 'create-new-2');

    expect(findLatestMessageTodoInsertion([
      orphanUpdate,
      first,
      result('create-new-1', 'Task #new-1 created successfully: Inspect logs'),
      second,
      result('create-new-2', 'Task #new-2 created successfully: Fix renderer'),
    ])).toMatchObject({
      key: 'todo-new-task-1',
      todos: [
        { content: 'Inspect logs', status: 'pending' },
        { content: 'Fix renderer', status: 'pending' },
      ],
    });
  });

  it('findLatestMessageTodoInsertion clears the pinned plan when the latest Task update deletes the last task', () => {
    const create = tool('task1', 'TaskCreate', { subject: 'Collect logs' }, 'create-1');
    const remove = tool('task2', 'TaskUpdate', { taskId: 'abc', status: 'deleted' }, 'update-1');

    expect(findLatestMessageTodoInsertion([
      create,
      result('create-1', 'Task #abc created successfully: Collect logs'),
      remove,
    ])).toBeNull();
  });

  it('findLatestMessageTodoInsertion keeps remaining tasks when the latest Task update deletes one task', () => {
    const first = tool('task1', 'TaskCreate', { subject: 'Collect logs' }, 'create-1');
    const second = tool('task2', 'TaskCreate', { subject: 'Write summary' }, 'create-2');
    const remove = tool('task3', 'TaskUpdate', { taskId: 'abc', status: 'deleted' }, 'update-1');

    expect(findLatestMessageTodoInsertion([
      first,
      result('create-1', 'Task #abc created successfully: Collect logs'),
      second,
      result('create-2', 'Task #def created successfully: Write summary'),
      remove,
    ])).toMatchObject({
      key: 'todo-task1',
      source: 'task',
      todos: [{ content: 'Write summary', status: 'pending' }],
    });
  });

  it('keeps other completed tasks when the latest Task update deletes one completed task', () => {
    const first = tool('task1', 'TaskCreate', { subject: 'Collect logs' }, 'create-1');
    const second = tool('task2', 'TaskCreate', { subject: 'Write summary' }, 'create-2');
    const completeFirst = tool('task3', 'TaskUpdate', { taskId: 'abc', status: 'completed' }, 'update-1');
    const completeSecond = tool('task4', 'TaskUpdate', { taskId: 'def', status: 'completed' }, 'update-2');
    const removeFirst = tool('task5', 'TaskUpdate', { taskId: 'abc', status: 'deleted' }, 'update-3');

    expect(findLatestMessageTodoInsertion([
      first,
      result('create-1', 'Task #abc created successfully: Collect logs'),
      second,
      result('create-2', 'Task #def created successfully: Write summary'),
      completeFirst,
      completeSecond,
      removeFirst,
    ])).toMatchObject({
      key: 'todo-task1',
      source: 'task',
      todos: [{ content: 'Write summary', status: 'completed' }],
    });
  });

  it('treats TaskGet deleted results as clearing the latest task plan', () => {
    const create = tool('task1', 'TaskCreate', { subject: 'Collect logs' }, 'create-1');
    const getDeleted = tool('task2', 'TaskGet', { taskId: 'abc' }, 'get-1');

    expect(findLatestMessageTodoInsertion([
      create,
      result('create-1', 'Task #abc created successfully: Collect logs'),
      getDeleted,
      result('get-1', JSON.stringify({
        task: { id: 'abc', subject: 'Collect logs', status: 'deleted' },
      })),
    ])).toBeNull();
  });

  it.each([
    ['compact', JSON.stringify({ tasks: [] })],
    ['pretty-printed', `\r\n\t ${JSON.stringify({ tasks: [] }, null, 2)}\n`],
  ])('treats explicit empty TaskList snapshots (%s) as clearing the latest task plan', (_name, snapshot) => {
    const create = tool('task1', 'TaskCreate', { subject: 'Collect logs' }, 'create-1');
    const listEmpty = tool('task2', 'TaskList', {}, 'list-1');

    expect(findLatestMessageTodoInsertion([
      create,
      result('create-1', 'Task #abc created successfully: Collect logs'),
      listEmpty,
      result('list-1', snapshot),
    ])).toBeNull();
  });

  it('treats deleted-only TaskList snapshots as clearing the latest task plan', () => {
    const create = tool('task1', 'TaskCreate', { subject: 'Collect logs' }, 'create-1');
    const listDeleted = tool('task2', 'TaskList', {}, 'list-1');

    expect(findLatestMessageTodoInsertion([
      create,
      result('create-1', 'Task #abc created successfully: Collect logs'),
      listDeleted,
      result('list-1', JSON.stringify({
        tasks: [{ id: 'abc', status: 'deleted' }],
      })),
    ])).toBeNull();
  });

  it('parses Codex update_plan text and structured plan statuses', () => {
    expect(extractPlanTodos('update_plan', { text: '1. Read code\n2. Run tests' })).toEqual([
      { content: 'Read code', status: 'in_progress' },
      { content: 'Run tests', status: 'pending' },
    ]);

    expect(extractPlanTodos('update_plan', {
      plan: [
        { step: 'Inspect logs', status: 'completed' },
        { step: 'Patch shared layer', status: 'inProgress' },
      ],
    })).toEqual([
      { content: 'Inspect logs', status: 'completed' },
      { content: 'Patch shared layer', status: 'in_progress' },
    ]);
  });

  it('keeps Codex update_plan and Claude Task* batches in separate cards', () => {
    const codex = tool('plan1', 'update_plan', {
      plan: [{ step: 'Check desktop', status: 'in_progress' }],
    });
    const taskCreate = tool('task1', 'TaskCreate', { subject: 'Check mobile' }, 'task-use-1');

    const insertions = findMessageTodoInsertions([
      codex,
      taskCreate,
      result('task-use-1', 'Task #abc created successfully: Check mobile'),
    ]);

    expect([...insertions.values()].map((item) => [item.key, item.source, item.todos[0]?.content])).toEqual([
      ['todo-plan1', 'codex', 'Check desktop'],
      ['todo-task1', 'task', 'Check mobile'],
    ]);
  });

  it('preserves task state when Codex plan updates appear between Task calls', () => {
    const create = tool('task1', 'TaskCreate', { subject: 'Collect logs' }, 'create-1');
    const codex = tool('plan1', 'update_plan', {
      plan: [{ step: 'Check desktop', status: 'in_progress' }],
    });
    const update = tool('task2', 'TaskUpdate', { taskId: 'abc', status: 'completed' }, 'update-1');

    const insertions = findMessageTodoInsertions([
      create,
      result('create-1', 'Task #abc created successfully: Collect logs'),
      codex,
      update,
    ]);

    expect(insertions.get(2)?.todos).toEqual([
      { content: 'Check desktop', status: 'in_progress' },
    ]);
    expect(insertions.get(3)?.todos).toEqual([
      { content: 'Collect logs', status: 'completed' },
    ]);
  });

  it('groups Claude TaskCreate/TaskUpdate/TaskList/TaskGet into task todo cards', () => {
    const create = tool('task1', 'TaskCreate', { subject: 'Collect logs' }, 'create-1');
    const update = tool('task2', 'TaskUpdate', { taskId: 'abc', status: 'running' }, 'update-1');
    const list = tool('task3', 'TaskList', {}, 'list-1');
    const get = tool('task4', 'TaskGet', { taskId: 'def' }, 'get-1');

    const insertions = findMessageTodoInsertions([
      create,
      result('create-1', 'Task #abc created successfully: Collect logs'),
      update,
      list,
      result('list-1', JSON.stringify({
        tasks: [
          { id: 'abc', subject: 'Collect logs', status: 'completed' },
          { id: 'def', subject: 'Write summary', status: 'running' },
        ],
      })),
      get,
      result('get-1', JSON.stringify({
        task: { id: 'def', subject: 'Write summary', status: 'completed' },
      })),
    ]);

    expect([...insertions.keys()]).toEqual([5]);
    expect(insertions.get(5)?.todos).toEqual([
      { content: 'Collect logs', status: 'completed' },
      { content: 'Write summary', status: 'completed' },
    ]);
  });

  it('preserves existing task titles when TaskList snapshots only include id and status', () => {
    const create = tool('task1', 'TaskCreate', { subject: 'Collect logs' }, 'create-1');
    const list = tool('task2', 'TaskList', {}, 'list-1');

    const insertions = findMessageTodoInsertions([
      create,
      result('create-1', 'Task #abc created successfully: Collect logs'),
      list,
      result('list-1', JSON.stringify({
        tasks: [
          { id: 'abc', status: 'completed' },
        ],
      })),
    ]);

    expect([...insertions.keys()]).toEqual([2]);
    expect(insertions.get(2)?.todos).toEqual([
      { content: 'Collect logs', status: 'completed' },
    ]);
  });

  it('ignores orphan Claude TaskUpdate rows without task content', () => {
    const update = tool('task-update-15', 'TaskUpdate', { taskId: '15', status: 'completed' }, 'update-15');

    const insertions = findMessageTodoInsertions([
      update,
      result('update-15', 'Updated task #15 status'),
    ]);

    expect([...insertions.values()]).toEqual([]);
  });

  it('does not render id-only task todo cards from partial history', () => {
    const update = tool('task-update-15', 'TaskUpdate', { taskId: '15', status: 'completed' }, 'update-15');
    const messages = [
      normalized(update),
      normalized(result('update-15', 'Updated task #15 status')),
    ];

    const items = buildMessageRenderItems(messages, { isSessionStreaming: false });

    expect(items).toEqual([]);
  });

  it('buildMessageRenderItems emits a shared todo card instead of raw plan tool rows', () => {
    const messages = [
      normalized({
        clientId: 'user1',
        role: 'user',
        content: 'start',
        createdAt: '2026-01-01T00:00:00.000Z',
      }, 'user'),
      normalized(tool('plan1', 'update_plan', { text: '1. Inspect\n2. Patch' })),
      normalized({
        clientId: 'answer1',
        role: 'assistant',
        content: 'Done',
        createdAt: '2026-01-01T00:00:02.000Z',
      }, 'assistant'),
    ];

    const items = buildMessageRenderItems(messages, { isSessionStreaming: true });

    expect(items.map((item) => item.type)).toEqual(['message', 'todo', 'message']);
    expect(items[1]).toMatchObject({
      type: 'todo',
      key: 'todo-plan1',
      isStreaming: false,
      todos: [
        { content: 'Inspect', status: 'in_progress' },
        { content: 'Patch', status: 'pending' },
      ],
    });
  });

  it('marks only the plan card in the active tail work segment as live', () => {
    const items = buildMessageRenderItems([
      normalized(tool('plan-before-answer', 'update_plan', {
        plan: [{ step: 'Old task', status: 'completed' }],
      })),
      normalized({
        clientId: 'progress-boundary',
        role: 'assistant',
        content: 'Finished that step.',
        createdAt: '2026-01-01T00:00:07.000Z',
      }, 'assistant'),
      normalized(tool('plan-after-answer', 'update_plan', {
        plan: [{ step: 'Current task', status: 'in_progress' }],
      })),
    ], { isSessionStreaming: true });

    const todos = items.filter((item) => item.type === 'todo');
    expect(todos).toHaveLength(2);
    expect(todos[0]).toMatchObject({ key: 'todo-plan-before-answer', isStreaming: false });
    expect(todos[1]).toMatchObject({ key: 'todo-plan-after-answer', isStreaming: true });
  });

  it('buildMessageRenderItems hides plan tool results after rendering the todo card', () => {
    const messages = [
      normalized(tool('plan1', 'update_plan', { text: '1. Inspect\n2. Patch' }, 'plan-use-1')),
      normalized(result('plan-use-1', 'plan updated')),
    ];

    const items = buildMessageRenderItems(messages, { isSessionStreaming: true });

    expect(items.map((item) => item.type)).toEqual(['todo']);
  });

  it('buildMessageRenderItems keeps completed todo cards visible outside work groups', () => {
    const messages = [
      normalized({
        clientId: 'user1',
        role: 'user',
        content: 'start',
        createdAt: '2026-01-01T00:00:00.000Z',
      }, 'user'),
      normalized(tool('plan1', 'update_plan', { text: '1. Inspect\n2. Patch' })),
      normalized({
        clientId: 'answer1',
        role: 'assistant',
        content: 'Done',
        createdAt: '2026-01-01T00:00:02.000Z',
      }, 'assistant'),
    ];

    const items = buildMessageRenderItems(messages, { isSessionStreaming: false });

    expect(items.map((item) => item.type)).toEqual(['message', 'todo', 'message']);
  });
});

describe('createLivePlanTracker', () => {
  it('tracks repeated update_plan snapshots sharing the same toolUseId and clears on empty plan', () => {
    const tracker = createLivePlanTracker();
    expect(tracker.getPlan()).toBeNull();

    expect(
      tracker.applyToolUse(
        'update_plan',
        {
          plan: [
            { step: 'Step A', status: 'in_progress' },
            { step: 'Step B', status: 'pending' },
          ],
        },
        'plan:turn-1',
      ),
    ).toBe(true);
    expect(tracker.getPlan()).toEqual([
      { content: 'Step A', status: 'in_progress' },
      { content: 'Step B', status: 'pending' },
    ]);

    expect(
      tracker.applyToolUse(
        'update_plan',
        {
          plan: [
            { step: 'Step A', status: 'in_progress' },
            { step: 'Step B', status: 'pending' },
          ],
        },
        'plan:turn-1',
      ),
    ).toBe(false);

    expect(
      tracker.applyToolUse(
        'update_plan',
        {
          plan: [
            { step: 'Step A', status: 'completed' },
            { step: 'Step B', status: 'in_progress' },
          ],
        },
        'plan:turn-1',
      ),
    ).toBe(true);
    expect(tracker.getPlan()).toEqual([
      { content: 'Step A', status: 'completed' },
      { content: 'Step B', status: 'in_progress' },
    ]);

    expect(tracker.applyToolUse('update_plan', { plan: [] }, 'plan:turn-1')).toBe(true);
    expect(tracker.getPlan()).toBeNull();
  });

  it('tracks Claude TaskCreate/TaskUpdate across tool_result_full and ignores unrelated tool results', () => {
    const tracker = createLivePlanTracker();
    expect(tracker.applyToolUse('Read', { file_path: '/tmp/a.ts' }, 'read-1')).toBe(false);
    expect(tracker.applyToolResult('read-1', 'file contents')).toBe(false);

    expect(tracker.applyToolUse('TaskCreate', { subject: 'Inspect logs' }, 'tc-1')).toBe(true);
    expect(tracker.getPlan()).toEqual([{ content: 'Inspect logs', status: 'pending' }]);
    expect(tracker.applyToolResult('tc-1', 'Task #1 created successfully: Inspect logs')).toBe(false);

    expect(tracker.applyToolUse('TaskCreate', { subject: 'Fix bug' }, 'tc-2')).toBe(true);
    expect(tracker.applyToolResult('tc-2', 'Task #2 created successfully: Fix bug')).toBe(false);

    expect(tracker.applyToolUse('TaskUpdate', { taskId: '1', status: 'completed' }, 'tu-1')).toBe(true);
    expect(tracker.applyToolUse('TaskUpdate', { taskId: '2', status: 'in_progress' }, 'tu-2')).toBe(true);
    expect(tracker.getPlan()).toEqual([
      { content: 'Inspect logs', status: 'completed' },
      { content: 'Fix bug', status: 'in_progress' },
    ]);
  });

  it('stays hidden for seeded history until current turn updates a seeded task', () => {
    const tracker = createLivePlanTracker();
    tracker.seedFromMessages([
      { role: 'user', clientId: 'u1', content: 'Run migration' },
      { role: 'tool_use', clientId: 'c1', toolName: 'TaskCreate', toolUseId: 'tc-1', toolInput: { subject: 'Backup' } },
      { role: 'tool_result', clientId: 'r1', toolUseId: 'tc-1', content: { toolUseId: 'tc-1', result: 'Task #1 created successfully: Backup' } },
      { role: 'tool_use', clientId: 'c2', toolName: 'TaskCreate', toolUseId: 'tc-2', toolInput: { subject: 'Migrate' } },
      { role: 'tool_result', clientId: 'r2', toolUseId: 'tc-2', content: { toolUseId: 'tc-2', result: 'Task #2 created successfully: Migrate' } },
      { role: 'tool_use', clientId: 'c3', toolName: 'TaskUpdate', toolUseId: 'tu-1', toolInput: { taskId: '1', status: 'completed' } },
    ]);
    expect(tracker.getPlan()).toBeNull();

    expect(tracker.applyToolUse('TaskUpdate', { taskId: '2', status: 'in_progress' }, 'tu-2')).toBe(true);
    expect(tracker.getPlan()).toEqual([
      { content: 'Backup', status: 'completed' },
      { content: 'Migrate', status: 'in_progress' },
    ]);
  });

  it('merges late history so a continuation TaskUpdate can resolve a previously created task', () => {
    const tracker = createLivePlanTracker();
    expect(tracker.applyToolUse('TaskUpdate', { taskId: '1', status: 'in_progress' }, 'tu-live')).toBe(false);
    expect(tracker.getPlan()).toBeNull();

    tracker.seedFromMessages([
      { role: 'user', clientId: 'u1', content: 'Run migration' },
      { role: 'tool_use', clientId: 'c1', toolName: 'TaskCreate', toolUseId: 'tc-1', toolInput: { subject: 'Backup' } },
      { role: 'tool_result', clientId: 'r1', toolUseId: 'tc-1', content: { toolUseId: 'tc-1', result: 'Task #1 created successfully: Backup' } },
    ]);

    expect(tracker.getPlan()).toEqual([{ content: 'Backup', status: 'in_progress' }]);
  });

  it.each(['TaskList', 'TaskGet'] as const)('recovers a persisted %s result without replaying the persisted tool use', (toolName) => {
    const tracker = createLivePlanTracker();
    const input = toolName === 'TaskGet' ? { taskId: '1' } : {};
    const task = { id: '1', subject: 'Backup', status: 'in_progress' };
    const resultText = JSON.stringify(toolName === 'TaskGet' ? { task } : { tasks: [task] });
    expect(tracker.applyToolUse(toolName, input, 'live-task')).toBe(false);

    tracker.seedFromMessages([
      { role: 'tool_use', clientId: 'persisted-use', toolName, toolUseId: 'live-task', toolInput: input },
      { role: 'tool_use', clientId: 'other-use', toolName: 'TaskList', toolUseId: 'other-task', toolInput: {} },
      { role: 'tool_result', clientId: 'live-result', toolUseId: 'live-task', content: resultText },
      { role: 'tool_result', clientId: 'other-result', toolUseId: 'other-task', content: '{"tasks":[]}' },
    ]);
    expect(tracker.getPlan()).toEqual([{ content: 'Backup', status: 'in_progress' }]);
  });

  it.each(['before', 'after', 'persisted-only'])('resolves TaskCreate bindings with live result timing: %s', (order) => {
    const tracker = createLivePlanTracker();
    tracker.applyToolUse('TaskCreate', { subject: 'Backup' }, 'live-create');
    tracker.applyToolUse('TaskUpdate', { taskId: order === 'persisted-only' ? '1' : '2', status: 'completed' }, 'live-update');
    const applyLiveResult = () => tracker.applyToolResult('live-create', 'Task #2 created successfully: Backup');
    if (order === 'before') applyLiveResult();

    tracker.seedFromMessages([
      { role: 'tool_use', clientId: 'persisted-create', toolName: 'TaskCreate', toolUseId: 'live-create', toolInput: { subject: 'Do not replay' } },
      { role: 'tool_result', clientId: 'persisted-result', toolUseId: 'live-create', content: 'Task #1 created successfully: Backup' },
    ]);
    if (order === 'after') {
      expect(tracker.getPlan()).toBeNull();
      applyLiveResult();
    }
    expect(tracker.getPlan()).toEqual([{ content: 'Backup', status: 'completed' }]);
  });

  it('applies Codex terminal plan snapshot without activating on empty non-plan turns', () => {
    const idle = createLivePlanTracker();
    expect(idle.applyTerminalSnapshot([])).toBe(false);
    expect(idle.getPlan()).toBeNull();

    const active = createLivePlanTracker();
    active.applyToolUse('update_plan', { plan: [{ step: 'Run tests', status: 'in_progress' }] }, 'plan:t1');
    expect(active.applyTerminalSnapshot([{ step: 'Run tests', status: 'completed' }])).toBe(true);
    expect(active.getPlan()).toEqual([{ content: 'Run tests', status: 'completed' }]);
  });
});

describe('properties from fix history: formatDuration', () => {
  const parse = (label: string) => {
    const match = /^(?:(\d+)d )?(?:(\d+)h )?(?:(\d+)m)?(?: ?(\d+)s)?$/.exec(label);
    expect(match, label).not.toBeNull();
    const [, d, h, m, sec] = match!;
    for (const [value, limit] of [[sec, 60], [m, 60], [h, 24]] as const) {
      if (value !== undefined) expect(Number(value), label).toBeLessThan(limit);
    }
    if (d !== undefined || h !== undefined) expect(m, label).toBeDefined();
    return Number(d ?? 0) * 86_400 + Number(h ?? 0) * 3_600 + Number(m ?? 0) * 60 + Number(sec ?? 0);
  };
  const ms = fc.oneof(
    fc.integer({ min: 0, max: 40 * 86_400_000 }),
    fc.integer({ min: 0, max: 7_300_000 }),
    fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, -1),
  );

  it('every unit stays in range, hours always carry minutes, and the label round-trips', () => {
    fc.assert(
      fc.property(ms, ms, (a, b) => {
        const total = Math.max(1, Math.round((Number.isFinite(a) ? a : 0) / 1000));
        const shown = parse(formatDuration(a));
        expect(shown).toBe(total >= 3_600 ? total - (total % 60) : total);
        const [lo, hi] = [a, b].map((v) => (Number.isFinite(v) ? v : 0)).sort((x, y) => x - y);
        expect(parse(formatDuration(lo))).toBeLessThanOrEqual(parse(formatDuration(hi)));
      }),
      { seed: 20261240, numRuns: 500 },
    );
  });
});
