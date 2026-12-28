import path from 'node:path';
import type { Session } from '@cindy/maker-core';
import {
  canHostControlPiSubagentRun,
  controlPiSubagentRuns,
  isPiSubagentTerminal,
  listPiSubagentRuns,
  piSubagentRunRoot,
} from '@cindy/maker-core/pi-subagent-runs';
import { throwIpcError } from '../utils/ipcValidate.js';
import { awaitActiveWorktreeBaseRefresh } from '../worktree/baseRefreshFence.js';

type LiveSession = Pick<Session, 'agentKind' | 'resumeBackgroundTask' | 'stopBackgroundTask'> & {
  readonly workDir?: string;
  readonly remoteHostId?: string | null;
  readonly agentDeviceId?: string | null;
};

export interface PiSubagentControlPorts {
  getUserDataDir(): string;
  getLiveSession(sessionId: string): LiveSession | undefined;
  captureWriteAuthority?(): () => void;
  listRuns?: typeof listPiSubagentRuns;
  controlRuns?: typeof controlPiSubagentRuns;
  hostPid?: number;
}

export function createPiSubagentControl(ports: PiSubagentControlPorts) {
  const listRuns = ports.listRuns ?? listPiSubagentRuns;
  const controlRuns = ports.controlRuns ?? controlPiSubagentRuns;
  const hostPid = ports.hostPid ?? process.pid;
  const runRoot = (sessionId: string) =>
    piSubagentRunRoot(path.join(ports.getUserDataDir(), 'pi-agent-home'), sessionId);
  const capture = () => ports.captureWriteAuthority?.() ?? (() => {});
  const foreignOwner = () => throwIpcError('PRECONDITION_FAILED',
    'This Subagent run belongs to another running Cindy instance. Control it from that window.');

  async function stopDetachedTask(sessionId: string, taskId: string): Promise<boolean> {
    const assertCurrent = capture();
    assertCurrent();
    const root = runRoot(sessionId);
    const run = (await listRuns(root)).find(candidate => candidate.taskId === taskId || candidate.runId === taskId);
    assertCurrent();
    if (!run) return false;
    if (!isPiSubagentTerminal(run.state) && !canHostControlPiSubagentRun(run, hostPid)) foreignOwner();
    const controlled = await controlRuns(root, run.runId, 'stop', {
      beforeMailboxWrite: () => { assertCurrent(); return true; },
    });
    return controlled > 0;
  }

  async function control(input: unknown) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throwIpcError('INVALID_PARAMS', 'PI Subagent control input required');
    const body = input as Record<string, unknown>;
    if (typeof body.sessionId !== 'string' || !body.sessionId)
      throwIpcError('INVALID_PARAMS', 'sessionId required');
    if (typeof body.taskId !== 'string' || !body.taskId)
      throwIpcError('INVALID_PARAMS', 'taskId required');
    if (body.action !== 'stop' && body.action !== 'steer' && body.action !== 'follow_up' && body.action !== 'resume')
      throwIpcError('INVALID_PARAMS', 'action must be stop, steer, follow_up, or resume');
    if (body.action !== 'stop' &&
        (typeof body.message !== 'string' || !body.message.trim() || body.message.length > 32_000))
      throwIpcError('INVALID_PARAMS', 'message must contain 1..32000 characters');
    const assertCurrent = capture();
    assertCurrent();
    const root = runRoot(body.sessionId);
    const run = (await listRuns(root)).find(candidate => candidate.taskId === body.taskId || candidate.runId === body.taskId);
    assertCurrent();
    if (!run) throwIpcError('NOT_FOUND', 'PI Subagent run not found');
    if (body.childId !== undefined && (typeof body.childId !== 'string' || !body.childId))
      throwIpcError('INVALID_PARAMS', 'childId must be a non-empty string');
    const childId = typeof body.childId === 'string' ? body.childId : undefined;
    if (childId && !run.tasks.some(task => task.childId === childId))
      throwIpcError('NOT_FOUND', 'PI Subagent child not found');
    const terminal = isPiSubagentTerminal(run.state);
    if (body.action === 'resume') {
      const live = ports.getLiveSession(body.sessionId);
      if (!terminal || live?.agentKind !== 'pi')
        throwIpcError('UNSUPPORTED_CAPABILITY', 'Resume requires a loaded parent PI task and a terminal run.');
      assertCurrent();
      if (!live.remoteHostId && !live.agentDeviceId) {
        try {
          await awaitActiveWorktreeBaseRefresh({ sessionId: body.sessionId, workDir: live.workDir });
        } catch (error) {
          throwIpcError(
            'PRECONDITION_FAILED',
            error instanceof Error ? error.message : 'Worktree base refresh blocked',
          );
        }
        assertCurrent();
      }
      await live.resumeBackgroundTask(run.taskId, body.message as string, childId, assertCurrent);
      return { ok: true as const, controlled: 1 };
    }
    if (terminal) throwIpcError('UNSUPPORTED_CAPABILITY', 'PI Subagent control requires an active run');
    if (!canHostControlPiSubagentRun(run, hostPid)) foreignOwner();
    const controlled = await controlRuns(root, run.runId, body.action, body.action === 'stop'
      ? { ...(childId ? { childId } : {}), beforeMailboxWrite: () => { assertCurrent(); return true; } }
      : { message: body.message as string, ...(childId ? { childId } : {}),
        beforeMailboxWrite: () => { assertCurrent(); return true; } });
    return { ok: controlled > 0, controlled };
  }

  return { control, stopDetachedTask };
}
