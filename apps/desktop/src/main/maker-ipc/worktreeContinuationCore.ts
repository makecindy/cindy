import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import type { AgentInputCoordinator } from './agent-input-coordinator.js';
import type { createWorkingDirectoryRecovery } from './workingDirectoryRecovery.js';
import { getManagedWorktreeBasePath } from '../../shared/managedWorktreePaths.js';

type Queue = Pick<AgentInputCoordinator, 'getQueueBlock' | 'getProjection' | 'getQueueControlSnapshot'
  | 'isPausedForUncertainDelivery' | 'resume' | 'retryLastError'>;

interface ContinuationPorts {
  queue: Queue;
  recovery: ReturnType<typeof createWorkingDirectoryRecovery>;
  current(): boolean;
  readDirectory(id: string): Promise<string | null>;
  readiness(id: string, dir: string): Promise<'ready' | 'retry' | 'gone'>;
}

export function isTemporaryWorkspaceInput(head: AgentInputQueuedMessage | undefined): boolean {
  if (!head?.localRendererInput || head.held || head.silent || head.sharedTaskAuthor || head.createOpts.remoteHostId) return false;
  const dir = head.createOpts.workingDir;
  return !!dir && !!getManagedWorktreeBasePath(dir.replace(/\\/g, '/'));
}

const continuing = new Set<string>();

export async function continueInTemporaryWorkspace(
  sessionId: string,
  failureId: unknown,
  ports: ContinuationPorts,
) {
  const { queue, recovery } = ports;
  if (typeof failureId !== 'string' || !failureId || continuing.has(sessionId)) return null;
  const head = queue.getQueueControlSnapshot(sessionId).pendingQueue[0];
  if (!head || !isTemporaryWorkspaceInput(head)) return null;
  const dir = head.createOpts.workingDir;
  const current = () => {
    if (!ports.current() || queue.isPausedForUncertainDelivery(sessionId)) return false;
    const block = queue.getQueueBlock(sessionId);
    if (block?.code !== 'WORKDIR_MISSING' || block.queuedMessageId !== head.clientId) return false;
    const state = queue.getProjection(sessionId);
    return state.recovery?.kind === 'queue-head' && state.recovery.workdirFailureId === failureId
      && !state.queueAbortPending && !state.queueInteractionLocks.length && !state.queueEditLocks.length
      && queue.getQueueControlSnapshot(sessionId).pendingQueue[0] === head
      && state.recovery.canContinueInTemporaryWorkspace === true && head.createOpts.workingDir === dir;
  };
  if (!current()) return null;
  continuing.add(sessionId);
  try {
    if (await ports.readDirectory(sessionId) !== dir || !current()
      || await ports.readiness(sessionId, dir) !== 'gone' || !current()
      || await ports.readDirectory(sessionId) !== dir || !current()) return null;

    const assertWritable = () => {
      if (!current()) throw new Error('Worktree continuation expired');
    };
    const selected = await recovery.recover(sessionId, dir, undefined, [], 'unrestored-worktree', { assertWritable });
    if (!selected || !current() || !recovery.isFallback(sessionId, dir)) return null;
    return queue.getProjection(sessionId).queuePaused
      ? queue.resume(sessionId)
      : await queue.retryLastError(sessionId);
  } finally {
    continuing.delete(sessionId);
  }
}
