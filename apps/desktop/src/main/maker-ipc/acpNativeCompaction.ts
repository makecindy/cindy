import type { Maker, Session } from '@cindy/maker-core';
import { throwIpcError } from '../utils/ipcValidate.js';
import { closeBotRuntimeIfIdle, isFailedRuntimeRefresh } from './botCompactRuntimeRefresh.js';
import { compactAcpSessionNatively, type AcpNativeCompactionDeps } from './manualSessionCompactionCore.js';

export { compactAcpSessionNatively, NativeSessionUnrecoverableError } from './manualSessionCompactionCore.js';
export type { AcpCompactableSession, AcpCompactionRow, AcpNativeCompactionDeps } from './manualSessionCompactionCore.js';

export async function compactAcpSessionBeforeRebuild(
  sessionId: string,
  instructions: string | undefined,
  hooks: Parameters<typeof compactAcpSessionNatively>[2],
  deps: Omit<AcpNativeCompactionDeps, 'getLive'> & { maker: Maker; retryFailedClose?: boolean },
) {
  const { maker, retryFailedClose, ...nativeDeps } = deps;
  const live = retryFailedClose ? maker.getSession(sessionId) : undefined;
  if (live?.agentKind === 'acp' && isFailedRuntimeRefresh(maker, live)) {
    return { native: null, failedRefresh: live };
  }
  const native = await compactAcpSessionNatively(sessionId, instructions, hooks, {
    ...nativeDeps,
    getLive: (id) => maker.getSession(id),
  });
  return { native, failedRefresh: undefined };
}

export interface AcpRebuildSession {
  isTurnRunning(): boolean;
  getTurnGeneration(): number;
  hasLiveBackgroundWork(): Promise<boolean>;
}

export interface AcpRebuildPorts<Live extends AcpRebuildSession, Prepared, Result> {
  getLive(): Live | undefined;
  failedRefresh?: Live;
  beforeMutation?: () => Promise<void>;
  prepare(live: Live | undefined): Promise<Prepared | null>;
  close(live: Live): Promise<'closed' | 'deferred' | void>;
  beforeDelivery?: () => Promise<void>;
  commit(prepared: Prepared): Promise<Result>;
}

export async function closeAcpSessionForRebuild(
  maker: Maker, live: Session, opts?: { retryFailedClose?: boolean },
): Promise<'closed' | 'deferred' | void> {
  if (opts?.retryFailedClose) return await closeBotRuntimeIfIdle(maker, live) ? 'closed' : undefined;
  return maker.closeSessionIfCurrent(live, 'runtime-refresh', { onlyIfIdle: true });
}

export async function rebuildIdleAcpSession<Live extends AcpRebuildSession, Prepared, Result>(
  ports: AcpRebuildPorts<Live, Prepared, Result>,
): Promise<Result | { noop: true }> {
  const live = ports.getLive();
  if (ports.failedRefresh && ports.failedRefresh !== live) throwIpcError('PRECONDITION_FAILED', 'The active task changed');
  if (live?.isTurnRunning()) throwIpcError('PRECONDITION_FAILED', 'Cannot compact while a turn is running');
  const generation = live?.getTurnGeneration();
  const assertCurrent = () => {
    if (ports.getLive() !== live || live?.getTurnGeneration() !== generation) {
      throwIpcError('PRECONDITION_FAILED', 'The active task changed');
    }
    if (live?.isTurnRunning()) throwIpcError('PRECONDITION_FAILED', 'The task is busy');
  };
  const assertIdle = async () => {
    assertCurrent();
    if (await live?.hasLiveBackgroundWork()) throwIpcError('PRECONDITION_FAILED', 'The task is busy');
    assertCurrent();
  };
  const assertClosed = () => {
    if (ports.getLive()) throwIpcError('PRECONDITION_FAILED', 'Could not close the original task');
  };
  await assertIdle();
  await ports.beforeMutation?.();
  const prepared = await ports.prepare(live);
  if (prepared === null) return { noop: true };
  await assertIdle();
  assertCurrent();
  if (live && await ports.close(live) !== 'closed') {
    throwIpcError('PRECONDITION_FAILED', 'Could not close the original task');
  }
  assertClosed();
  await ports.beforeDelivery?.();
  assertClosed();
  return ports.commit(prepared);
}
