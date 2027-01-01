import path from 'node:path';
import { DL_SESSION_REFERENCE_CAPABILITY_CHANNEL, ORCA_WORKER_PERMISSION_PREFERENCE } from '@cindy/device-link';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { MakerMemoryManager } from '@cindy/maker-core';
import { createCrossAgentOperations } from '../../../desktop/src/main/cross-agent-convert/crossAgentOperationsCore.js';
import { createMyIssuesSnapshotFile, handleMyIssuesList, handleMyIssuesSnapshot } from '../../../desktop/src/main/github-issue/myIssuesQueryCore.js';
import { MyIssuesService, type MyIssuesServiceDeps } from '../../../desktop/src/main/github-issue/myIssuesService.js';
import type { NewMakerWorktreeBranchPreferenceSnapshot } from '../../../desktop/src/main/maker-host/newMakerWorktreeBranchPreferenceCache.js';
import { MAKER_INVOKE, MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.js';
import { createHelpAsk, createHelpFeedbackDrafts, type HelpAskPorts } from '../../../desktop/src/main/maker-ipc/helpOperationsCore.js';
import type { IpcHandler } from '../../../desktop/src/main/maker-ipc/ipcHandlerRegistry.js';
import { registerNewMakerWorktreeBranchPreferenceHandler } from '../../../desktop/src/main/maker-ipc/newMakerWorktreeBranchPreferenceHandler.js';
import {
  assertWorkerPermissionReset, describeWorkerPermissionPreference, readWorkerPermissionResetConfirmation,
} from '../../../desktop/src/main/maker-ipc/workerPermissionPreference.js';
import type { OrcaWorkerPermissionMode } from '../../../desktop/src/shared/orca-worker-permission-mode.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';

type Call = Pick<HostIpcHandlerContext, 'owner' | 'signal' | 'assertCallerAuthorized' | 'callerDocument'>;
type Guard = () => void;

export interface SessionToolsPorts {
  authority: HostTaskWriteAdmissionDeps;
  ownerDir(): string;
  profileDir(): string;
  profileLease(): Guard & { assertDeliveryCurrent?: Guard };
  publish(channel: string, payload: unknown): void;
  setQueueExpanded(sessionId: string, expanded: boolean): Promise<unknown>;
  branchPreferences: {
    get(baseRepo: string): Promise<NewMakerWorktreeBranchPreferenceSnapshot | null>;
    apply(input: { baseRepo: string; sourceBranch: string }, assertCurrent: Guard): Promise<NewMakerWorktreeBranchPreferenceSnapshot>;
  };
  workerPermission: {
    read(): Promise<OrcaWorkerPermissionMode | null>;
    reset(assertCurrent: Guard, validateCurrent?: (value: OrcaWorkerPermissionMode | null) => void): Promise<void>;
  };
  memory(): Pick<MakerMemoryManager, 'resetAll'> | null;
  help: HelpAskPorts;
  issues: Omit<MyIssuesServiceDeps, 'writeSnapshot' | 'readScope'>;
}

export function createHostSessionTools(ports: SessionToolsPorts) {
  const { authority } = ports;

  const authorize = (call: Call) => {
    if (!call.assertCallerAuthorized) throwIpcError('PERMISSION_DENIED', 'Trusted Cindy caller required');
    call.assertCallerAuthorized();
  };
  const readGuard = (call: Call): Guard => {
    authorize(call);
    const holdGeneration = authority.profileHoldGeneration();
    const check = () => {
      call.signal.throwIfAborted();
      authorize(call);
      if (authority.isOwnerBoundaryPending() || !matchesHostIpcOwnerStamp(call.owner, authority.readOwnerStamp()))
        throwIpcError('OWNER_CHANGED', 'Active account changed');
      if (authority.profileHoldGeneration() !== holdGeneration)
        throwIpcError('PRECONDITION_FAILED', 'Profile ownership changed while the request was waiting');
    };
    check();
    return check;
  };
  const writeGuard = (call: Call, lease = ports.profileLease()): Guard => {
    authorize(call);
    const admission = captureHostTaskWriteAdmission(authority, call);
    const check = () => {
      authorize(call);
      admission();
      lease();
    };
    check();
    return check;
  };
  const deliveryGuard = (call: Call, lease = ports.profileLease()): Guard => {
    return () => {
      call.signal.throwIfAborted();
      authorize(call);
      assertHostTaskOwner(authority, call.owner);
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease();
    };
  };
  const snapshotFile = createMyIssuesSnapshotFile(() => path.join(ports.ownerDir(), 'my-issues-snapshot.json'));
  const issues = new MyIssuesService({
    ...ports.issues,
    readScope: () => {
      const { dataOwnerId, ownerGeneration } = authority.readOwnerStamp();
      return `${dataOwnerId}:${ownerGeneration}:${authority.profileHoldGeneration()}`;
    },
    writeSnapshot: snapshot => {
      const admission = captureHostTaskWriteAdmission(authority);
      void snapshotFile.write(snapshot, admission).catch(() => undefined);
    },
  });
  const crossAgent = createCrossAgentOperations({
    emitStep: (_caller, event) => ports.publish('maker:cross-agent:step', event),
  });
  const ask = createHelpAsk(ports.help);
  const feedback = createHelpFeedbackDrafts({ file: () => path.join(ports.profileDir(), 'help-feedback-drafts.json') });

  const branchPreference = (call: Call, channel: string, request: unknown) => {
    const handlers = new Map<string, IpcHandler>();
    let deliver: Guard;
    registerNewMakerWorktreeBranchPreferenceHandler({ handle: (name, handler) => handlers.set(name, handler) }, {
      isDeviceLinkInvoke: () => false,
      assertTrustedCaller: () => authorize(call),
      async getPreference(baseRepo) {
        const check = readGuard(call);
        const preference = await ports.branchPreferences.get(baseRepo);
        check();
        return preference;
      },
      applyPreference(input) {
        const lease = ports.profileLease();
        const check = writeGuard(call, lease);
        deliver = typeof lease.assertDeliveryCurrent === 'function' ? deliveryGuard(call, lease) : check;
        return ports.branchPreferences.apply(input, check);
      },
      broadcast(name, snapshot) {
        deliver();
        ports.publish(name, snapshot);
      },
    });
    return handlers.get(channel)!(undefined, request);
  };

  const crossAgentCall = (call: Call) => {
    const check = readGuard(call);
    return { caller: call.callerDocument ?? 'local', assertCurrent: check };
  };

  return {
    [MAKER_INVOKE.INPUT_SET_EXPANDED]: async (call: Call, sessionId: unknown, expanded: unknown) => {
      if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256)
        throwIpcError('INVALID_PARAMS', 'sessionId required');
      const check = writeGuard(call);
      const result = await ports.setQueueExpanded(sessionId, expanded === true);
      check();
      return result;
    },
    [DL_SESSION_REFERENCE_CAPABILITY_CHANNEL]: (call: Call) => {
      readGuard(call);
      return { supported: true, version: 1 } as const;
    },
    [MAKER_INVOKE.GET_NEW_MAKER_WORKTREE_BRANCH_PREF]: (call: Call, request: unknown) =>
      branchPreference(call, MAKER_INVOKE.GET_NEW_MAKER_WORKTREE_BRANCH_PREF, request),
    [MAKER_INVOKE.APPLY_NEW_MAKER_WORKTREE_BRANCH_PREF]: (call: Call, request: unknown) =>
      branchPreference(call, MAKER_INVOKE.APPLY_NEW_MAKER_WORKTREE_BRANCH_PREF, request),
    [ORCA_WORKER_PERMISSION_PREFERENCE]: async (call: Call, raw: unknown) => {
      if (raw === undefined) {
        const check = readGuard(call);
        const override = await ports.workerPermission.read();
        check();
        return describeWorkerPermissionPreference(override);
      }
      const confirmed = readWorkerPermissionResetConfirmation(raw);
      const lease = ports.profileLease();
      const check = writeGuard(call, lease);
      const deliver = typeof lease.assertDeliveryCurrent === 'function' ? deliveryGuard(call, lease) : check;
      await ports.workerPermission.reset(check, confirmed ? undefined : override => assertWorkerPermissionReset(false, override));
      deliver();
      ports.publish(MAKER_PUSH.WORKER_CREATION_PREFS_APPLY, { workerPermissionMode: null, ownerStamp: call.owner });
      return describeWorkerPermissionPreference(null);
    },
    [MAKER_INVOKE.MAKER_MEMORY_RESET]: async (call: Call) => {
      const check = writeGuard(call);
      const deliver = deliveryGuard(call);
      const memory = ports.memory();
      if (!memory) throwIpcError('PRECONDITION_FAILED', 'Memory is unavailable');
      const result = await memory.resetAll(check);
      deliver();
      return result;
    },
    [MAKER_INVOKE.HELP_ASK]: (call: Call, request: unknown) => {
      const check = readGuard(call);
      return ask(request, check);
    },
    [MAKER_INVOKE.HELP_FEEDBACK_CREATE]: (call: Call, raw: unknown) => {
      const check = writeGuard(call);
      return feedback.create(raw, check, deliveryGuard(call));
    },
    [MAKER_INVOKE.MY_ISSUES_SNAPSHOT]: async (call: Call) => {
      const check = readGuard(call);
      const snapshot = await handleMyIssuesSnapshot({ read: snapshotFile.read });
      check();
      return snapshot;
    },
    [MAKER_INVOKE.MY_ISSUES_LIST]: async (call: Call, raw: unknown) => {
      const check = readGuard(call);
      const result = await handleMyIssuesList(raw, { list: options => issues.list(options) });
      check();
      return result;
    },
    'maker:cross-agent:detect': (call: Call, workingDir: unknown, agentKind: unknown) =>
      crossAgent.detect(crossAgentCall(call), workingDir, agentKind),
    'maker:cross-agent:convert': (call: Call, items: unknown) => {
      const check = writeGuard(call);
      return crossAgent.convert({ caller: call.callerDocument ?? 'local', assertCurrent: check }, items);
    },
  };
}
