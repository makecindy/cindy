import { createSessionActionRuntime } from '../../../desktop/src/main/maker-ipc/sessionActionRuntime.js';
import { realpathSync } from 'node:fs';
import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { captureHistoryAction, createSessionTreeActions, type SessionTreePorts } from '../../../desktop/src/main/maker-ipc/sessionTreeActionsCore.js';
import { createRewindOrchestration, type RewindOrchestrationPorts } from '../../../desktop/src/main/maker-orchestration/rewind.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

type HistoryRow = { status: string; agentKind: string | null; sdkSessionId: string | null; clearedAt?: number | null };
type RuntimePorts<L> = Parameters<typeof createSessionActionRuntime<HistoryRow, L>>[0];

export function bindSessionHistoryTree<L>(profile: string, lease: DomainAdmissionLease & { assertDeliveryCurrent?(): void },
  ports: Omit<SessionTreePorts<L>, 'assertWriter' | 'runtime'> & { runtime: RuntimePorts<L>; assertWriteGeneration?(committed: boolean): void }, rewind: RewindOrchestrationPorts) {
  const checkLease = captureDomainAdmission(profile, lease);
  const runtime = ports.runtime;
  function actions() {
    let admission: () => void = () => { throw new Error('Task history admission unavailable'); };
    const prepare = createSessionActionRuntime({
      ...runtime,
      async resume(id, row, checkOwner) {
        const check = () => { checkOwner(); admission(); };
        check();
        return runtime.resume(id, row, check);
      },
      async close(id, original) {
        if (runtime.getLive(id) === original) await runtime.close(id, original);
      },
    });
    return { ...ports, runtime: {
      current: (id: string) => runtime.getLive(id),
      prepare(id: string, kind: 'rewind' | 'pi-history', check: () => void) {
        admission = check;
        return prepare(id, kind);
      },
      async release(id: string, original: L, check: () => void) {
        const replaced = runtime.getLive(id) !== original;
        try {
          check();
          if (replaced) throw new Error('Task history runtime replaced');
        } finally {
          await prepare.release(id);
        }
      },
      discard: (id: string) => prepare.release(id),
    }, assertWriter(committed = false) {
      if (committed && typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else checkLease();
      ports.assertWriteGeneration?.(committed);
      if (realpathSync.native(getUserDataDir()) !== lease.profile)
        throwIpcError('PERMISSION_DENIED', 'Task history profile changed');
    } };
  }
  const orchestration = createRewindOrchestration(rewind);
  return { get(sessionId: unknown) { return createSessionTreeActions(actions()).get(sessionId); },
    navigate(sessionId: unknown, entryId: unknown, options?: unknown) {
      return createSessionTreeActions(actions()).navigate(sessionId, entryId, options);
    }, preview(sessionId: string, clientId: string) {
    if (typeof clientId !== 'string' || !clientId.length) throwIpcError('INVALID_PARAMS', 'clientId required');
    const guarded = actions();
    const action = captureHistoryAction(guarded, sessionId, clientId);
    return action.lock(async () => {
      const live = await action.prepare('rewind').catch(async (error: unknown) => {
        await guarded.runtime.discard(sessionId);
        throw error;
      });
      try {
        const check = () => {
          action.checkLocked();
          if ((rewind.getMaker().getSession(sessionId) ?? null) !== live) throw new Error('Preview runtime changed');
        };
        const result = await orchestration.previewRewindAtMessage(sessionId, clientId, check, action.verifyAnchor);
        action.checkLocked();
        return result;
      } finally {
        if (live) await guarded.runtime.release(sessionId, live, action.checkLocked);
        action.checkState();
      }
    });
  } };
}
