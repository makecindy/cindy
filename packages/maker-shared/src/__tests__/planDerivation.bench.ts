/**
 * Cost of deriving the current agent plan from a long task. Desktop runs this
 * on every structural update (render-item pass 1 and the pinned plan capsule)
 * and mobile on every render of a task. Claude Code's Task tools answer in
 * plain text ("Task #3 created successfully: …"), and plan derivation reads each
 * result several times.
 *
 * Run: pnpm --dir packages/maker-shared exec vitest bench --run src/__tests__/planDerivation.bench.ts
 */
import { bench, describe } from 'vitest';

import { getLatestMessageTodoState, type MessageRenderSourceMessageLike } from '../messageRender.js';

function taskHistory(turns: number): MessageRenderSourceMessageLike[] {
  const rows: MessageRenderSourceMessageLike[] = [];
  let nextTaskId = 1;
  for (let turn = 0; turn < turns; turn++) {
    const createdAt = new Date(1_700_000_000_000 + turn * 60_000).toISOString();
    rows.push({ clientId: `t${turn}-u`, role: 'user', content: 'Inspect this project', createdAt });
    rows.push({ clientId: `t${turn}-p`, role: 'assistant', content: 'Planning the work.', createdAt });
    const first = nextTaskId;
    nextTaskId += 2;
    const calls = [
      ['TaskCreate', { subject: `Step ${first}` }, `Task #${first} created successfully: Step ${first}`],
      ['TaskCreate', { subject: `Step ${first + 1}` }, `Task #${first + 1} created successfully: Step ${first + 1}`],
      ['TaskUpdate', { taskId: String(first), status: 'completed' }, `Updated task #${first} status`],
    ] as const;
    for (const [index, [toolName, toolInput, result]] of calls.entries()) {
      const toolUseId = `t${turn}-task-${index}`;
      rows.push({ clientId: `${toolUseId}-use`, role: 'tool_use', content: '', toolUseId, toolName, toolInput, createdAt });
      rows.push({ clientId: `${toolUseId}-result`, role: 'tool_result', content: result, toolUseId, createdAt });
    }
    rows.push({ clientId: `t${turn}-a`, role: 'assistant', content: 'Done.', turnCompleted: true, createdAt });
  }
  return rows;
}

for (const turns of [50, 200]) {
  const rows = taskHistory(turns);
  describe(`${rows.length} rows, ${turns * 3} Task calls`, () => {
    bench('getLatestMessageTodoState', () => {
      getLatestMessageTodoState(rows, { taskHistoryMayBeIncomplete: false });
    });
    bench('getLatestMessageTodoState (paged window)', () => {
      getLatestMessageTodoState(rows, { taskHistoryMayBeIncomplete: true });
    });
  });
}
