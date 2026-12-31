import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { assembleAccountRecordOperations } from '../../assembly/account-record-operations-stage5.js';
import type { SharedWiringServices } from '../../assembly/wiring/services.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { createAccountRecordSources } from '../account-record-sources.js';
import { createRecordEffects } from './recordEffects.js';
import { createSessionRecordExecutionRuntime, type SessionRecordRuntimePorts } from './sessionRecordExecutionRuntime.js';

export type SessionRecordWriteChannel =
  | 'local-db:messages:updateContent'
  | 'local-db:sessions:restore-if-archived';

export type SessionRecordWriteServices = Pick<
  SharedWiringServices,
  'admission' | 'sessionControlAdmission' | 'taskWriteAdmission' | 'profileDir' | 'inputQueue'
> & Partial<Pick<SharedWiringServices, 'captureWave4' | 'eventHub' | 'agentGraph'>>;

function expired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Session record request expired');
}

function unsupported(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'Operation unavailable in session record writes');
}

export function createSessionRecordWriteExecutor(ports: SessionRecordWriteServices) {
  return async function executeSessionRecordWrite(
    request: HostIpcHandlerContext,
    channel: SessionRecordWriteChannel,
    args: readonly unknown[],
  ): Promise<unknown> {
    if (getDeviceLinkInvokeContext()) {
      throwIpcError('PERMISSION_DENIED', 'Native document required');
    }
    if (request.caller !== 'local' || !request.callerDocument || !request.registerReplyCheck || !request.assertCallerAuthorized) {
      throwIpcError('PERMISSION_DENIED', 'Native document required');
    }
    const captured = ports.captureWave4?.(request);
    const grant = captured?.scope;
    const hub = ports.eventHub;
    if (!grant || !hub) {
      throwIpcError('PRECONDITION_FAILED', 'Original session record writer unavailable');
    }
    type WriteLease = { readonly profile: string; assertCurrent(): void; assertDeliveryCurrent?(): void };
    const readLease = (): WriteLease | null | undefined => ports.sessionControlAdmission?.current() ?? ports.admission;
    const initialLease = readLease();
    if (!initialLease) {
      throwIpcError('PRECONDITION_FAILED', 'Original session record writer unavailable');
    }
    const authority = ports.taskWriteAdmission;
    const boundLease = {
      profile: initialLease.profile,
      assertDeliveryCurrent() {
        grant.assertCurrent();
        if (readLease() !== initialLease) expired();
        if (typeof initialLease.assertDeliveryCurrent === 'function') initialLease.assertDeliveryCurrent();
        else initialLease.assertCurrent();
      },
      assertCurrent() {
        this.assertDeliveryCurrent();
        grant.assertBeforeCommit();
        authority.assertWritable();
        initialLease.assertCurrent();
      },
    };
    const initialOwner = authority.readOwnerStamp();
    const publish = (event: Record<string, unknown>) => {
      boundLease.assertDeliveryCurrent();
      const owner = authority.readOwnerStamp();
      if (!initialOwner || !owner || owner.dataOwnerId !== initialOwner.dataOwnerId || owner.ownerGeneration !== initialOwner.ownerGeneration) {
        expired();
      }
      hub.publish({ ...event, ownerStamp: owner });
    };
    const source = createAccountRecordSources({
      profileDir: ports.profileDir,
      lease: () => (readLease() === initialLease ? boundLease : null),
      profileHoldGeneration: () => authority.profileHoldGeneration(),
      assertWritable: () => boundLease.assertCurrent(),
      publish,
    });
    const effects = createRecordEffects({ publish });
    const busy: SessionRecordRuntimePorts['busy'] = id => Boolean(
      ports.inputQueue?.isTurnRunning?.(id)
        || ports.inputQueue?.hasPendingQueuedWork?.(id)
        || ports.agentGraph?.maker?.getSession?.(id)?.isTurnRunning?.(),
    );
    const runtime = createSessionRecordExecutionRuntime({
      ...effects,
      current: source.current,
      busy,
    });
    const target = runtime(channel, {
      document: grant.registration,
      origin: 'document',
      signal: grant.signal,
      sharedTask: false,
      registerReplyCheck: check => request.registerReplyCheck!(check),
      assertAuthorized(name) {
        if (name !== channel) expired();
        request.assertCallerAuthorized!();
        grant.assertCurrent();
      },
    });
    const actions = assembleAccountRecordOperations(source.current, () => ({
      records: {
        ...target.records,
        projectAccess: source.projectAccess,
        assertTopicWriter: unsupported,
        ensureTopic: unsupported,
        listTopics: unsupported,
        updateProfile: unsupported,
        approveAdditions: unsupported,
        generateDraft: unsupported,
        generateAvatar: unsupported,
      },
      shares: { prepareUnlock: unsupported, cancel: unsupported, commit: unsupported, observeCommitted: unsupported },
      outbox: { now: Date.now, withMediaLock: unsupported, assertMediaAvailable: unsupported },
    }));
    return Reflect.apply(actions.attach(target.caller)[channel], undefined, [...args]);
  };
}
