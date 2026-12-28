import type { Session } from '@cindy/maker-core';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getDeviceLinkInvokeContext, runOutsideDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { hasPendingMessageRewind } from '../../../../desktop/src/main/localDb/agentHandoffPendingQueries.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { createSessionActionRuntime } from '../../../../desktop/src/main/maker-ipc/sessionActionRuntime.js';
import { ownerGeneration } from '../../../../desktop/src/main/ownerContext.js';
import { requireString, throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DomainAdmissionLease } from '../../assembly/domain-admission.js';
import { storedSessionOptions } from '../input-queue.mjs';
import { retryStoppedRewind } from '../../../../desktop/src/main/maker-orchestration/sessionRewindCommitCore.js';
import { bindRewindCommitSource, type RewindSources } from '../m10/rewindCommitSource.js';
import {
  createHandoffWindowResolver, createHistoryNavigationRuntime, type HistoryNavigationPublisher, type HistoryReadExecutor, type HistoryReadRuntimePorts,
} from './historyReadRuntime.js';

export const SESSION_HISTORY_WRITE_CHANNELS = ['maker:navigate-session-tree', 'maker:rewind:commit'] as const;

export type SessionHistoryWriteChannel = typeof SESSION_HISTORY_WRITE_CHANNELS[number];

export function isSessionHistoryWriteChannel(name: string): name is SessionHistoryWriteChannel {
  return (SESSION_HISTORY_WRITE_CHANNELS as readonly string[]).includes(name);
}

type StoredSession = NonNullable<Awaited<ReturnType<HistoryReadRuntimePorts['readSession']>>>;
type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };
type HistoryCaches = { clearSessionThinkingSnapshots?(id: string): void; resetTurnPersistState?(id: string): void };

export type SessionHistoryWriteEngine = Pick<RewindSources, 'getMaker' | 'assertWritable' | 'drain' | 'restoreWorkspace' | 'publish'>;

export interface SessionHistoryWriteExecutor extends HistoryReadExecutor {
  readSession: HistoryReadRuntimePorts['readSession'];
  closeRuntime(id: string, expected: Session, opts?: { retryFailedClose?: boolean }): ReturnType<HistoryReadExecutor['closeRuntime']>;
  noteRewound(id: string): void;
  withInputStopped<T>(id: string, assertCurrent: () => void, action: () => Promise<T>): Promise<T>;
}

export interface SessionHistoryWritePorts {
  profile: string;
  admission(): Lease | null;
  readOwner(): HostIpcOwnerStamp | null;
  holdGeneration(): number;
  engine(): SessionHistoryWriteEngine | null;
  executor(): SessionHistoryWriteExecutor | null;
  contextRecovery: HistoryReadRuntimePorts['contextRecovery'];
  getMaker: HistoryReadRuntimePorts['getMaker'];
  publish(event: Record<string, unknown>): void;
}

export interface SessionHistoryWriteCall {
  readonly request: HostIpcHandlerContext;
  readonly document: string;
  readonly signal: AbortSignal;
  assertCurrent(): void;
  assertWritable?(): void;
}

function unsupported(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'Guarded local task history unavailable');
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Task history or writer changed');
}

type RewindCaller = { assertWritable(): void; underway(): void };

function admitUntilUnderway(source: SessionHistoryWriteCall): { call: SessionHistoryWriteCall; caller: RewindCaller } {
  let underway = false;
  const assertCurrent = () => {
    if (underway) return;
    source.signal.throwIfAborted();
    source.assertCurrent();
  };
  return {
    call: { ...source, signal: new AbortController().signal, assertCurrent },
    caller: {
      assertWritable() { if (!underway) source.assertWritable?.(); },
      underway() { underway = true; },
    },
  };
}

export function createSessionHistoryWrites(ports: SessionHistoryWritePorts) {
  const documentOf = (call: SessionHistoryWriteCall) => (document: string) => {
    if (document !== call.document || call.signal.aborted) return false;
    try { call.assertCurrent(); return true; } catch { return false; }
  };
  const transportOf = (call: SessionHistoryWriteCall) => (document: string) => {
    if (document !== call.document || call.request.signal.aborted) return false;
    try { call.request.assertCallerAuthorized?.(); return true; } catch { return false; }
  };
  const navigation: HistoryNavigationPublisher = {
    admitsCommitFor: snapshot => snapshot === getCurrentDbClientSnapshot() && !!ports.engine(),
    clearTaskCaches(id) {
      const history = ports.executor()?.autoResumeHistory(id) as HistoryCaches | undefined;
      history?.clearSessionThinkingSnapshots?.(id);
      history?.resetTurnPersistState?.(id);
    },
    deleted: value => ports.publish({ type: 'message_deleted', ...value }),
    row: (sessionId, message) => ports.publish({ type: 'message_created', sessionId, messageId: message.id, message, sessionAction: true }),
    patched: (sessionId, patch) => ports.publish({ type: 'session_changed', sessionId, patch }),
  };
  let navigate: ReturnType<typeof createHistoryNavigationRuntime> | undefined;

  function commitSource(engine: SessionHistoryWriteEngine, isDocumentCurrent: (document: string) => boolean, caller?: RewindCaller) {
    return bindRewindCommitSource({
      admission: () => ports.admission(), readOwner: () => ports.readOwner(),
      isDocumentCurrent, holdGeneration: () => ports.holdGeneration(),
      getMaker: () => ports.engine() === engine ? engine.getMaker() : null,
      assertWritable(session, id) { caller?.assertWritable(); engine.assertWritable(session, id); },
      underway: caller?.underway,
      drain: session => engine.drain(session),
      restoreWorkspace: typeof engine.restoreWorkspace === 'function' ? engine.restoreWorkspace.bind(engine) : engine.restoreWorkspace,
      publish(session, ids, check) {
        ports.executor()?.noteRewound(session.id);
        return engine.publish(session, ids, check);
      },
      conversation: {
        getSessionMeta: id => (ports.getMaker() ?? unsupported()).getSessionMeta(id),
        resolveHandoffWindow: createHandoffWindowResolver(() => ports.contextRecovery()),
        closeRuntime: session => (ports.executor() ?? unsupported()).closeRuntime(session.id, session, { retryFailedClose: true }),
        rewound(id, uuid) {
          const history = (ports.executor() ?? unsupported()).autoResumeHistory(id);
          history.setLastAssistantTranscriptUuid(id, uuid);
        },
      },
    });
  }

  function captureOrigin(ctx: HostIpcHandlerContext, isDocumentCurrent: (document: string) => boolean) {
    const lease = ports.admission();
    const owner = { ...ctx.owner };
    const document = ctx.callerDocument;
    const snapshot = getCurrentDbClientSnapshot();
    const hold = ports.holdGeneration();
    if (!lease || !document || !snapshot?.client.withMemberDatabase) return unsupported();
    if (!owner.dataOwnerId || !matchesHostIpcOwnerStamp(ports.readOwner(), owner) || snapshot.userId !== owner.dataOwnerId)
      throwIpcError('OWNER_CHANGED', 'Rewind belongs to another account');
    const deliver = () => {
      ctx.signal.throwIfAborted();
      ctx.assertCallerAuthorized?.();
      if (ctx.caller !== 'local' || ctx.callerDocument !== document || !isDocumentCurrent(document))
        throwIpcError('PERMISSION_DENIED', 'Rewind caller changed');
      if (!matchesHostIpcOwnerStamp(ports.readOwner(), owner) || getCurrentDbClientSnapshot() !== snapshot)
        throwIpcError('OWNER_CHANGED', 'Rewind account changed');
      if (ports.admission() !== lease) changed();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    };
    const write = () => {
      deliver();
      lease.assertCurrent();
      if (ports.holdGeneration() !== hold) changed();
    };
    write();
    return { write, deliver };
  }

  async function rewind(args: readonly unknown[], ctx: HostIpcHandlerContext, isDocumentCurrent: (document: string) => boolean,
    caller?: RewindCaller) {
    const id = requireString(args[0], 'sessionId');
    requireString(args[1], 'clientId');
    const engine = ports.engine() ?? unsupported();
    const maker = engine.getMaker() ?? unsupported();
    const commit = commitSource(engine, isDocumentCurrent, caller);
    if (maker.getSession(id)) return commit(args, ctx);
    const executor = ports.executor() ?? unsupported();
    const { write, deliver } = captureOrigin(ctx, isDocumentCurrent);
    const current = () => {
      write();
      if (ports.engine() !== engine || engine.getMaker() !== maker || ports.executor() !== executor) changed();
    };
    const runtime = createSessionActionRuntime<StoredSession, Session>({
      getLive: key => maker.getSession(key),
      async load(key) {
        current();
        const row = await executor.readSession(key);
        current();
        if (row && (row.remoteHostId || row.agentDeviceId || !row.workingDir)) return unsupported();
        return row ?? undefined;
      },
      ownerGeneration,
      hasPendingMessageRewind,
      async resume(key, row, assertCurrent) {
        const check = () => { assertCurrent(); current(); };
        check();
        return runOutsideDeviceLinkInvokeContext(() => executor.restoreSession(key, storedSessionOptions(row), check, {
          assertStartCurrent: check, onCreated() {}, afterListen() {},
          beforeListen(created) {
            check();
            if (maker.getSession(key) !== created) changed();
          },
        }));
      },
      async close(key, live) { await executor.closeRuntime(key, live); },
      holdsPendingRewind: live => live.agentKind === 'claude-code',
    });
    let restored: Session | null = null;
    try {
      restored = await runtime(id, 'rewind');
    } catch (error) {
      await runtime.release(id).catch(() => {});
      throw error;
    }
    let committed = false;
    try {
      if ((maker.getSession(id) ?? null) !== restored) changed();
      const result = await commit(args, { ...ctx, registerReplyCheck: () => {} }, restored === null);
      committed = true;
      return result;
    } finally {
      await runtime.release(id, { rewindCommitted: committed }).catch(() => {});
      if (committed) {
        deliver();
        ctx.registerReplyCheck?.(() => { try { deliver(); return true; } catch { return false; } });
      }
    }
  }

  return async function write(channel: SessionHistoryWriteChannel, args: readonly unknown[], source: SessionHistoryWriteCall) {
    const device = getDeviceLinkInvokeContext();
    const fromDevice = channel === 'maker:rewind:commit' && device?.channel === channel && !device.sharedTask &&
      device.controllerDeviceId === source.document && !!source.assertWritable;
    const { call, caller } = channel === 'maker:rewind:commit' ? admitUntilUnderway(source) : { call: source, caller: undefined };
    if (!isSessionHistoryWriteChannel(channel) || device && !fromDevice || call.request.caller !== 'local' ||
        call.request.callerDocument !== call.document)
      throwIpcError('PERMISSION_DENIED', 'Task history caller changed');
    call.assertCurrent();
    const isDocumentCurrent = documentOf(call);
    const assertRecipient = () => { source.signal.throwIfAborted(); source.assertCurrent(); };
    const ctx = { ...call.request, signal: call.signal, assertCallerAuthorized: call.assertCurrent,
      registerReplyCheck: (check: () => boolean) => call.request.registerReplyCheck?.(() => {
        try { assertRecipient(); return check(); } catch { return false; }
      }) };
    if (channel === 'maker:rewind:commit') {
      const run = async () => {
        const result = await rewind(args, ctx, isDocumentCurrent, caller);
        assertRecipient();
        return result;
      };
      if ((args[2] as { stopIfRunning?: unknown } | undefined)?.stopIfRunning !== true) return run();
      const { write: assertStop } = captureOrigin(ctx, isDocumentCurrent);
      const id = requireString(args[0], 'sessionId');
      if (ports.engine()?.getMaker()?.getSession(id)?.supportsGuardedRewind === false) return unsupported();
      return (ports.executor() ?? unsupported()).withInputStopped(id, assertStop,
        () => retryStoppedRewind(run));
    }
    navigate ??= createHistoryNavigationRuntime({
      profile: ports.profile, admission: () => ports.admission(), readOwner: () => ports.readOwner(),
      holdGeneration: () => ports.holdGeneration(), navigation,
      getMaker: () => ports.getMaker(),
      executor: () => ports.executor(),
      async readSession(id) { return (ports.executor() ?? unsupported()).readSession(id); },
      contextRecovery: () => ports.contextRecovery(),
    });
    return navigate[channel](args, ctx, isDocumentCurrent, transportOf(call));
  };
}
