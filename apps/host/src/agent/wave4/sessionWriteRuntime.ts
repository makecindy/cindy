import { realpathSync } from 'node:fs';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { MAKER_INVOKE, MAKER_PUSH } from '../../../../desktop/src/main/maker-ipc/channels.js';
import type { IpcHandler } from '../../../../desktop/src/main/maker-ipc/ipcHandlerRegistry.js';
import {
  getWorkerCreationSelection,
  getWorkerPermissionOverrideMirror,
  getWorkerRolesMirror,
  setWorkerCreationPrefsCache,
} from '../../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { registerNewMakerWorktreeBranchPreferenceHandler } from '../../../../desktop/src/main/maker-ipc/newMakerWorktreeBranchPreferenceHandler.js';
import { assertWorkerPermissionReset, describeWorkerPermissionPreference, readWorkerPermissionResetConfirmation } from '../../../../desktop/src/main/maker-ipc/workerPermissionPreference.js';
import type { AgentInputProjection, AgentInputCreateOpts, AgentInputQueuedMessage, AgentInputSessionRef } from '../../../../desktop/src/shared/agentInputQueue.js';
import type { HostOrca } from '../orca.js';
import type { createRequestDocumentRegistry } from '../../assembly/request-document.js';
import { applyNewMakerWorktreeBranchPreference, getNewMakerWorktreeBranchPreference } from '../worktree-branch-preferences.js';

interface SessionWriter {
  lifetime: AbortSignal;
  assertWritable(): void;
}
type Projection = Promise<AgentInputProjection>;
interface Queue {
  sessionControls(writer: SessionWriter): {
    cancelUsageLimitWait(id: string): Projection;
    compactInput(id: string, options: AgentInputCreateOpts, userName?: string): Projection;
    clearSession(id: string, clearedAt?: string): Projection;
    setInteractionLock(id: string, lock: string, locked: boolean): Projection;
    setEditLock(id: string, clientId: string, locked: boolean, options?: unknown): Projection;
    updateText(id: string, clientId: string, text: string, options?: unknown, expectedHost?: string, sessionRefs?: AgentInputSessionRef[]): Projection;
    updateContent(id: string, clientId: string, item: AgentInputQueuedMessage, expectedHost?: string): Projection;
  };
}

export interface SessionWriteRuntimePorts {
  lease(): (AdmissionLease & { assertDeliveryCurrent?(): void }) | null;
  captureDocument: ReturnType<typeof createRequestDocumentRegistry>['capture'];
  documentRole(document: string): string | null;
  holdGeneration(): number;
  assertWritable(): void;
  queue(): Queue | null;
  orca(): Pick<HostOrca, 'workerPreference'> | null;
  publish(channel: string, payload: unknown): void;
}

export function createSessionWriteRuntime(ports: SessionWriteRuntimePorts) {
  return function forRequest(call: HostIpcHandlerContext) {
    const lease = ports.lease();
    const database = getCurrentDbClientSnapshot();
    const profile = realpathSync.native(getUserDataDir());
    const document = call.callerDocument;
    if (!document || !lease || lease.profile !== profile || !database || database.userId !== call.owner.dataOwnerId)
      throwIpcError('PRECONDITION_FAILED', 'Original session writer is unavailable');
    const role = ports.documentRole(document);
    if (role !== 'main' && role !== 'secondary') throwIpcError('PERMISSION_DENIED', 'A session window is required');
    const hold = ports.holdGeneration();
    const deliver = () => {
      if (isAppSessionBoundaryPending() || getCurrentDbClientSnapshot() !== database || ports.lease() !== lease ||
          realpathSync.native(getUserDataDir()) !== profile || ports.documentRole(document) !== role)
        throwIpcError('PRECONDITION_FAILED', 'Original session writer retired');
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    };
    const scope = ports.captureDocument(call, getActiveDataOwnerPushStamp, { assertCurrent: deliver });
    if (!scope) throwIpcError('PERMISSION_DENIED', 'Original session document is unavailable');
    const assertWrite = () => {
      call.signal.throwIfAborted();
      scope.registration.signal.throwIfAborted();
      call.assertCallerAuthorized!();
      const owner = getActiveDataOwnerPushStamp();
      if (owner.ownerGeneration !== call.owner.ownerGeneration || owner.dataOwnerId !== call.owner.dataOwnerId)
        throwIpcError('OWNER_CHANGED', 'Original account retired');
      deliver();
      lease.assertCurrent();
      ports.assertWritable();
      if (ports.holdGeneration() !== hold) throwIpcError('PRECONDITION_FAILED', 'Session writer hold changed');
    };
    async function complete<T>(result: Promise<T>) {
      const committed = await result;
      scope!.assertCurrent();
      return committed;
    }
    return {
      queue() {
        const queue = ports.queue();
        if (!queue) throwIpcError('PRECONDITION_FAILED', 'Input queue unavailable');
        const controls = queue.sessionControls({ lifetime: scope.registration.signal, assertWritable() {
          assertWrite();
          if (ports.queue() !== queue) throwIpcError('PRECONDITION_FAILED', 'Input queue retired');
        } });
        function action<A extends unknown[]>(run: (...args: A) => Projection) {
          return async (...args: A) => {
            scope!.assertCurrent();
            const value = await complete(run(...args));
            if (ports.queue() !== queue) throwIpcError('PRECONDITION_FAILED', 'Input queue retired');
            return value;
          };
        }
        return {
          clearSession: action(controls.clearSession),
          compactInput: action(controls.compactInput),
          cancelUsageLimitWait: action(controls.cancelUsageLimitWait),
          setEditLock: action(controls.setEditLock),
          setInteractionLock: action(controls.setInteractionLock),
          updateText: action(controls.updateText),
          updateContent: action(controls.updateContent),
        };
      },
      applyBranchPreference(input: unknown) {
        scope.assertCurrent();
        const handlers = new Map<string, IpcHandler>();
        registerNewMakerWorktreeBranchPreferenceHandler({ handle: (name, handler) => handlers.set(name, handler) }, {
          isDeviceLinkInvoke: () => false, assertTrustedCaller: assertWrite, getPreference: getNewMakerWorktreeBranchPreference,
          applyPreference: value => applyNewMakerWorktreeBranchPreference(value, assertWrite),
          broadcast(channel, snapshot) { scope.assertCurrent(); ports.publish(channel, snapshot); },
        });
        return complete(Promise.resolve(handlers.get(MAKER_INVOKE.APPLY_NEW_MAKER_WORKTREE_BRANCH_PREF)!(undefined, input)));
      },
      async workerPermission(input?: unknown) {
        scope.assertCurrent();
        const orca = ports.orca();
        if (!orca) throwIpcError('PRECONDITION_FAILED', 'Worker preference unavailable');
        const original = () => {
          if (ports.orca() !== orca) throwIpcError('PRECONDITION_FAILED', 'Worker preference owner retired');
        };
        if (input === undefined) {
          const readCheck = () => { original(); assertWrite(); };
          readCheck();
          call.registerReplyCheck?.(() => { try { readCheck(); return true; } catch { return false; } });
          const value = await complete(orca.workerPreference.read());
          readCheck();
          return describeWorkerPermissionPreference(value);
        }
        const confirmed = readWorkerPermissionResetConfirmation(input);
        await complete(orca.workerPreference.reset(() => { original(); assertWrite(); },
          confirmed ? undefined : value => assertWorkerPermissionReset(false, value)));
        original();
        scope.assertCurrent();
        if (getWorkerRolesMirror(call.owner) !== null || getWorkerCreationSelection(call.owner) !== null ||
            getWorkerPermissionOverrideMirror(call.owner) !== undefined) {
          setWorkerCreationPrefsCache({ workerPermissionMode: null, ownerStamp: { ...call.owner } });
        }
        ports.publish(MAKER_PUSH.WORKER_CREATION_PREFS_APPLY, { workerPermissionMode: null, ownerStamp: call.owner });
        return describeWorkerPermissionPreference(null);
      },
    };
  };
}
