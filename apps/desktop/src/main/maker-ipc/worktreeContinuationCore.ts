import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { workdirDiagnosticErrorCode, type WorkdirDiagnosticLogger } from '../workdirDiagnostics.js';
import type { AgentInputCoordinator } from './agent-input-coordinator.js';
import type { createWorkingDirectoryRecovery } from './workingDirectoryRecovery.js';
import { getManagedWorktreeBasePath } from '../../shared/managedWorktreePaths.js';

type Queue = Pick<AgentInputCoordinator, 'getTemporaryWorkspaceInput' | 'getProjection' | 'resume' | 'retryLastError'>;

interface ContinuationPorts {
  queue: Queue;
  log: Pick<WorkdirDiagnosticLogger, 'warn'>;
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
  let stage = 'queue-check';
  const expired = new Error('Worktree continuation expired');
  continuing.add(sessionId);
  try {
    const head = queue.getTemporaryWorkspaceInput(sessionId, failureId);
    if (!head) return null;
    const dir = head.createOpts.workingDir;
    const current = () => ports.current() && queue.getTemporaryWorkspaceInput(sessionId, failureId) === head
      && head.createOpts.workingDir === dir;
    if (!current()) return null;
    stage = 'read-directory';
    if (await ports.readDirectory(sessionId) !== dir || !current()) return null;
    stage = 'readiness';
    if (await ports.readiness(sessionId, dir) !== 'gone' || !current()) return null;
    stage = 'recheck-directory';
    if (await ports.readDirectory(sessionId) !== dir || !current()) return null;

    const assertWritable = () => {
      if (!current()) throw expired;
    };
    stage = 'recover';
    const selected = await recovery.recover(sessionId, dir, undefined, [], 'unrestored-worktree', { assertWritable });
    if (!selected || !current() || !recovery.isFallback(sessionId, dir)) return null;
    stage = 'retry';
    return queue.getProjection(sessionId).queuePaused
      ? queue.resume(sessionId)
      : await queue.retryLastError(sessionId);
  } catch (error) {
    if (error !== expired && !(error instanceof Error && error.name === 'AbortError')) {
      ports.log.warn('temporary workspace continuation failed', { stage, code: workdirDiagnosticErrorCode(error) });
    }
    return null;
  } finally {
    continuing.delete(sessionId);
  }
}
