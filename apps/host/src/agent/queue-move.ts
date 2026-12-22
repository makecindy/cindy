import { assertCindyMakeSessionAvailable } from '../../../desktop/src/main/cindy-make/featureGate.js';
import { takeOverLocalAgentVisibleSession } from '../../../desktop/src/main/local-agent/visibleSessions.js';
import { assertReviewSessionExternalInputAllowed } from '../../../desktop/src/main/reviewer/reviewSessionInputPolicy.js';
import { assertTaskAcceptsInput } from '../../../desktop/src/main/task-migration/moveFence.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export async function prepareLocalQueueMove(
  sessionId: string, readSession: (id: string) => Promise<{ source?: string | null }>, check: () => void,
): Promise<void> {
  check();
  const row = await readSession(sessionId);
  check();
  assertCindyMakeSessionAvailable(row.source);
  if (row.source === 'plugin-page') throwIpcError('UNSUPPORTED_CAPABILITY', 'Page tasks do not accept Agent input');
  await assertReviewSessionExternalInputAllowed(sessionId, () => row.source ?? null);
  check();
  assertTaskAcceptsInput(sessionId);
  await takeOverLocalAgentVisibleSession(sessionId);
}
