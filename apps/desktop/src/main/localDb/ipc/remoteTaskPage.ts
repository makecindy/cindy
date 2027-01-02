import { projectRemoteSessionResult } from '../../device-link/remoteBotSessionBoundary.js';
import { isProvisionalSession } from '../provisionalSessions.js';
import { projectSessionListRows, type SessionListRow } from '../sessionQueries.js';

type TaskCursor = { id: string; updatedAt: number };
type Task = ReturnType<typeof projectSessionListRows>[number] & Pick<SessionListRow, 'sideChatCount'>;

export async function readRemoteTaskPage(input: {
  limit: number;
  before?: TaskCursor;
  includePinned: boolean;
  read(cap: number, before: TaskCursor | undefined, includePinned: boolean): Promise<SessionListRow[]>;
  resolveContextWindow?: Parameters<typeof projectSessionListRows>[1];
  assertCurrent(): void;
}) {
  const pinned: Task[] = [];
  const tasks: Task[] = [];
  let before = input.before;
  for (;;) {
    const cap = input.limit + 1;
    const rows = await input.read(cap, before, !before && input.includePinned);
    const ordinary = rows.filter(row => row.session.pinnedAt == null);
    const nonProvisional = rows.filter(row => !isProvisionalSession(row.session.id));
    const projected = projectSessionListRows(nonProvisional, input.resolveContextWindow)
      .map((task, index) => ({ ...task, sideChatCount: nonProvisional[index].sideChatCount }));
    const visible = await projectRemoteSessionResult('local-db:sessions:list', projected) as Task[];
    input.assertCurrent();
    for (const task of visible) {
      if (task.pinnedAt != null) pinned.push(task);
      else tasks.push(task);
    }
    if (tasks.length > input.limit || ordinary.length < cap) break;
    const last = ordinary[ordinary.length - 1].session;
    before = { id: last.id, updatedAt: last.updatedAt };
  }
  const tail = tasks[input.limit - 1];
  return {
    sessions: [...tasks.slice(0, input.limit), ...pinned],
    nextCursor: tasks.length > input.limit ? { id: tail.id, updatedAt: Date.parse(tail.updatedAt) } : null,
  };
}
