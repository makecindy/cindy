import { getLatestMessageTodoState, isPlanUserBoundary } from '@cindy/maker-shared/message-render';
import { bench, describe } from 'vitest';

import { buildCachedRenderItems, buildRenderItems } from '@/components/chat/MessageStream';
import { createPinnedPlanStateProjection } from '@/components/new-chat/PinnedPlanPanel';
import {
  createStreamingMessageProjection,
  createStreamingWorkGroupProjection,
} from '@/components/chat/streamingMessageProjection';
import type { ChatMessage } from '@/lib/makerChatStore';

function history(turns: number, tailRole: 'assistant' | 'thinking'): ChatMessage[] {
  const rows: ChatMessage[] = [];
  const at = () => new Date(1_700_000_000_000 + rows.length * 1000).toISOString();
  for (let turn = 0; turn < turns; turn++) {
    const id = `t${turn}`;
    rows.push({ clientId: `${id}-u`, role: 'user', content: 'Inspect this project', createdAt: at() });
    rows.push({ clientId: `${id}-k`, role: 'thinking', content: 'Let me look at the files first.', createdAt: at(), thinkingDurationMs: 800 });
    rows.push({ clientId: `${id}-p`, role: 'assistant', content: 'Checking the files.', createdAt: at() });
    rows.push({
      clientId: `${id}-t`, role: 'tool_use', content: '', createdAt: at(),
      toolUseId: `${id}-tool`, toolName: 'Read', toolInput: { file_path: '/project/src/app.ts' },
    });
    rows.push({ clientId: `${id}-r`, role: 'tool_result', content: 'export const answer = 42;', createdAt: at(), toolUseId: `${id}-tool` });
    rows.push({
      clientId: `${id}-a`, role: 'assistant', createdAt: at(), turnCompleted: true,
      content: '# Findings\n\n' + 'A detailed explanation with `code` and **bold** text.\n\n'.repeat(20),
    });
  }
  rows.push({ clientId: 'live-u', role: 'user', content: 'Continue', createdAt: at() });
  rows.push({ clientId: 'live-k', role: 'thinking', content: 'Planning the next step.', createdAt: at(), thinkingDurationMs: 300 });
  rows.push({
    clientId: 'live-t', role: 'tool_use', content: '', createdAt: at(),
    toolUseId: 'live-tool', toolName: 'Read', toolInput: { file_path: '/project/src/next.ts' },
  });
  rows.push({ clientId: 'live-r', role: 'tool_result', content: 'export {};', createdAt: at(), toolUseId: 'live-tool' });
  rows.push({ clientId: 'live-tail', role: tailRole, content: 'Hmm', createdAt: at(), isStreaming: true });
  return rows;
}

function pipeline(turns: number, tailRole: 'assistant' | 'thinking') {
  let messages = history(turns, tailRole);
  const project = createStreamingMessageProjection();
  const groups = createStreamingWorkGroupProjection();
  const options = { workingDir: '/project', markdownImageTargetCache: new Map() };
  const frame = () => {
    const tail = messages[messages.length - 1];
    messages = [...messages.slice(0, -1), { ...tail, content: `${tail.content} next` }];
    const projected = project(messages, [options], () =>
      buildCachedRenderItems(messages, undefined, undefined, options),
    );
    return groups(projected.items, true);
  };
  frame();
  return frame;
}

for (const turns of [50, 200]) {
  describe(`${turns} turns (${turns * 6 + 5} rows), one flush`, () => {
    const assistantFrame = pipeline(turns, 'assistant');
    const thinkingFrame = pipeline(turns, 'thinking');
    bench('assistant text tail', () => { assistantFrame(); });
    bench('thinking tail', () => { thinkingFrame(); });
  });
}

function planHistory(turns: number): ChatMessage[] {
  const rows: ChatMessage[] = [];
  let nextTaskId = 1;
  for (const row of history(turns, 'assistant')) {
    rows.push(row);
    if (!row.clientId.endsWith('-p')) continue;
    const id = row.clientId.slice(0, -2);
    const first = nextTaskId;
    const calls = [
      { toolName: 'TaskCreate', input: { subject: `Step ${first}` }, result: `Task #${first} created successfully: Step ${first}` },
      { toolName: 'TaskCreate', input: { subject: `Step ${first + 1}` }, result: `Task #${first + 1} created successfully: Step ${first + 1}` },
      { toolName: 'TaskUpdate', input: { taskId: String(first), status: 'completed' }, result: `Updated task #${first} status` },
    ];
    nextTaskId += 2;
    for (const [index, call] of calls.entries()) {
      const toolUseId = `${id}-task-${index}`;
      rows.push({
        clientId: `${toolUseId}-use`, role: 'tool_use', content: '', createdAt: row.createdAt, toolUseId,
        toolName: call.toolName, toolInput: call.input,
      });
      rows.push({ clientId: `${toolUseId}-result`, role: 'tool_result', createdAt: row.createdAt, toolUseId, content: call.result });
    }
  }
  return rows;
}

function derivePlanEveryFlush(messages: readonly ChatMessage[]) {
  let boundary = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (isPlanUserBoundary(messages[index])) { boundary = index; break; }
  }
  return { todoState: getLatestMessageTodoState(messages, { taskHistoryMayBeIncomplete: false }), boundary };
}

for (const turns of [50, 200, 400]) {
  const rows = planHistory(turns);
  bench(`incomplete Task history with ${turns} turns`, () => {
    buildRenderItems(rows, undefined, undefined, { historyWindowIncomplete: true });
  });
}

for (const [name, rows] of [
  ['200 turns without plans', () => history(200, 'assistant')],
  ['200 turns with Task plans', () => planHistory(200)],
] as const) {
  describe(`pinned plan state, ${name}, one answer flush`, () => {
    const flusher = () => {
      let messages = rows();
      return () => {
        const tail = messages[messages.length - 1];
        messages = [...messages.slice(0, -1), { ...tail, content: `${tail.content} next` }];
        return messages;
      };
    };
    const everyFlush = flusher();
    const projectedFlush = flusher();
    const projection = createPinnedPlanStateProjection();
    projection(projectedFlush(), false);
    bench('derive every flush (previous PinnedPlanPanel)', () => { derivePlanEveryFlush(everyFlush()); });
    bench('createPinnedPlanStateProjection', () => { projection(projectedFlush(), false); });
  });
}
