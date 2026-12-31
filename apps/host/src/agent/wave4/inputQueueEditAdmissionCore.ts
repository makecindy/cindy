import { assertTaskAcceptsInput } from '../../../../desktop/src/main/task-migration/moveFence.js';
import { prepareLocalQueueMove } from '../queue-move.js';

export function assertLocalQueueEditAdmitted(
  sessionId: string,
  assertBoundary: () => void,
): void {
  assertBoundary();
  assertTaskAcceptsInput(sessionId);
}

export async function prepareLocalQueueEdit<Row extends { source?: string | null } | null | undefined>(
  sessionId: string,
  readSession: (id: string) => Promise<Row>,
  assertBoundary: () => void,
): Promise<Row> {
  const recheck = () => assertLocalQueueEditAdmitted(sessionId, assertBoundary);
  let stored!: Row;
  await prepareLocalQueueMove(
    sessionId,
    async (id) => {
      stored = await readSession(id);
      return stored ?? {};
    },
    recheck,
  );
  recheck();
  return stored;
}

export function queueEditBase<Row extends object>(row: Row) {
  const { files: _files, sessionRefs: _refs, sessionRefDevices: _devices, agentReferences: _agents, ...base } = row as Row & {
    files?: unknown; sessionRefs?: unknown; sessionRefDevices?: unknown; agentReferences?: unknown;
  };
  return base;
}
