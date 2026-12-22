import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { remoteAgentErrorCode } from '@cindy/device-link';
import type { ForkRequest } from '@cindy/maker-shared/fork-request';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { forkRequestIpcError } from '../../../../desktop/src/main/maker-ipc/forkRequestErrorCore.js';
import { createForkOrchestration, type ForkOrchestrationPorts } from '../../../../desktop/src/main/maker-orchestration/fork.js';
import { isForkError } from '../../../../desktop/src/main/maker-orchestration/sessionBranchCreationCore.js';
import { isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { SharedWiringServices } from '../../assembly/wiring/services.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { HistoryWriteIsolation } from '../history-write-isolation.js';
import { openSessionHistoryForkSources, type SettledFork } from '../m9/sessionHistoryForkSources.js';

type Sources = Awaited<ReturnType<typeof openSessionHistoryForkSources>>;
type SourcePorts = Parameters<typeof openSessionHistoryForkSources>[0];
type HistoryRuntime = ReturnType<SourcePorts['runtime']>;
type Executor = HistoryRuntime['executor'];
type Graph = NonNullable<SharedWiringServices['agentGraph']>;
type Lease = NonNullable<ReturnType<NonNullable<SharedWiringServices['sessionControlAdmission']>['current']>>;
type Snapshot = NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>;

export type SessionBranchServices = Pick<SharedWiringServices,
  'agentGraph' | 'captureWave4' | 'eventHub' | 'hostLog' | 'profileHolds' | 'sessionControlAdmission' | 'taskWriteAdmission'> & {
  readonly inputQueue: SharedWiringServices['inputQueue'] & { branchExecutor?(): Executor };
  readonly interactionBroker: { pending(sessionId: string): readonly unknown[] };
  readonly pendingHandoff: HistoryRuntime['pendingHandoff'];
  readonly sessionDraftPorts: { emitSessionCreated(sessionId: string): void };
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUEST_KEYS = new Set(['version', 'action', 'requestId', 'sourceSessionId', 'messageClientId', 'target']);

function unavailable(reason: string): never {
  throwIpcError('PRECONDITION_FAILED', reason);
}

function identifier(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value || value.length > 512) throwIpcError('INVALID_PARAMS', `Invalid ${name}`);
  return value;
}

export function readForkCall(args: readonly unknown[]):
  | { kind: 'capabilities' } | { kind: 'request'; request: ForkRequest } | { kind: 'legacy'; source: string; message: string } {
  const [first, second] = args;
  if (first && typeof first === 'object' && !Array.isArray(first)) {
    const input = first as Record<string, unknown>;
    if (args.length > 1) throwIpcError('INVALID_PARAMS', 'Invalid fork request');
    if (input.action === 'capabilities' && Object.keys(input).length === 1) return { kind: 'capabilities' };
    if (Object.keys(input).some(key => !REQUEST_KEYS.has(key)) || input.version !== 1
      || (input.action !== 'create' && input.action !== 'status') || typeof input.requestId !== 'string' || !REQUEST_ID.test(input.requestId))
      throwIpcError('INVALID_PARAMS', 'Invalid fork request');
    if (input.target !== undefined) throwIpcError('UNSUPPORTED_CAPABILITY', 'History handoff is unavailable');
    return { kind: 'request', request: {
      version: 1, action: input.action, requestId: input.requestId,
      sourceSessionId: identifier(input.sourceSessionId, 'sourceSessionId'),
      messageClientId: identifier(input.messageClientId, 'messageClientId'),
    } };
  }
  if (args.length !== 2) throwIpcError('INVALID_PARAMS', 'Invalid fork request');
  return { kind: 'legacy', source: identifier(first, 'sourceSessionId'), message: identifier(second, 'messageClientId') };
}

export function readSideChatCall(args: readonly unknown[]): { parent: string; child?: string } {
  const [input] = args;
  if (args.length !== 1) throwIpcError('INVALID_PARAMS', 'Invalid side chat request');
  if (typeof input === 'string') return { parent: identifier(input, 'sourceSessionId') };
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => key !== 'parentSessionId' && key !== 'childId'))
    throwIpcError('INVALID_PARAMS', 'Invalid side chat request');
  const request = input as Record<string, unknown>;
  const child = identifier(request.childId, 'childId');
  if (!UUID.test(child)) throwIpcError('INVALID_PARAMS', 'Invalid side chat ID');
  return { parent: identifier(request.parentSessionId, 'sourceSessionId'), child };
}

function sideChatError(error: unknown): never {
  if (isIpcError(error) && !isForkError(error)) throw error;
  const code = (error as { code?: string } | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  if (code === 'SOURCE_NOT_FOUND') throwIpcError('NOT_FOUND', 'Source task is unavailable');
  if (code === 'REMOTE_NOT_SUPPORTED') throwIpcError('UNSUPPORTED_CAPABILITY', 'Native history is on another execution host');
  if (code === 'NO_PRIOR_ASSISTANT' || code === 'SOURCE_NEVER_RAN') throwIpcError('NO_PRIOR_ASSISTANT', 'Wait for the first completed reply');
  const remote = remoteAgentErrorCode(message);
  throwIpcError('PRECONDITION_FAILED', remote
    ? `[${remote}] Could not create a side chat from this history`
    : isForkError(error) && code === 'UNSUPPORTED_HISTORY'
      ? 'The current history cannot be used for a side chat'
      : 'Could not create a side chat from this history');
}

export function createSessionBranchExecutor(ports: SessionBranchServices) {
  const remote = async (): Promise<never> => throwIpcError('UNSUPPORTED_CAPABILITY', 'Native history is on another execution host');
  let runtime: { graph: Graph; executor: Executor; value: HistoryRuntime } | undefined;
  let opened: { snapshot: Snapshot; lease: Lease; hold: number; sources: Promise<Sources>; isolation?: HistoryWriteIsolation } | undefined;
  let retiring = Promise.resolve();
  let unwatchHolds: (() => void) | undefined;
  const settledForks = new Map<string, SettledFork>();

  function watchHolds() {
    unwatchHolds ??= ports.profileHolds?.subscribe?.(() => {
      const previous = opened;
      opened = undefined;
      unwatch();
      if (previous) retireInBackground(previous);
    });
  }

  function unwatch() {
    const stop = unwatchHolds;
    unwatchHolds = undefined;
    stop?.();
  }

  function historyRuntime(): HistoryRuntime {
    const graph = ports.agentGraph;
    const executor = ports.inputQueue.branchExecutor?.();
    if (!graph || !executor) unavailable('Original history executor unavailable');
    if (runtime?.graph === graph && runtime.executor === executor) return runtime.value;
    const maker = graph.maker;
    const resolveHandoffWindow: ForkOrchestrationPorts['resolveHandoffWindow'] = async (id, route) => {
      const { agentKind, model, providerId, agentDeviceId, remoteHostId } = route;
      if (!model || remoteHostId || agentKind === 'acp') return null;
      return graph.contextRecovery.resolveHandoffWindow(id, { agentKind, model, providerId, agentDeviceId });
    };
    const branches = createForkOrchestration({
      getMaker: () => maker, resolveHandoffWindow,
      sharedTask: { authorizeHistory: remote, authorizeExecutor: remote, release: remote, invoke: remote },
    });
    const value: HistoryRuntime = {
      branches, executor, pendingHandoff: ports.pendingHandoff,
      getSession: id => maker.getSession(id),
      hasPending: id => ports.interactionBroker.pending(id).length > 0,
    };
    runtime = { graph, executor, value };
    return value;
  }

  function retire(previous: NonNullable<typeof opened>) {
    const close = previous.sources.then(sources => sources.close(), () => undefined)
      .finally(() => previous.isolation?.close());
    retiring = retiring.then(() => close).catch(() => undefined);
    return close;
  }

  function retireInBackground(previous: NonNullable<typeof opened>) {
    retire(previous).catch((error: unknown) =>
      ports.hostLog.warn('session history writer close failed', { code: (error as { code?: unknown })?.code }));
  }

  function historyDirectory(id: string): string {
    const row = getCurrentDbClientSnapshot()?.client.withMemberDatabase?.(db =>
      db.prepare('SELECT working_dir AS workingDir FROM sessions WHERE id = ?').get(id) as { workingDir: string | null } | undefined);
    if (!row?.workingDir || !path.isAbsolute(row.workingDir)) unavailable('Session working directory unavailable');
    return row.workingDir;
  }

  function sources(): Promise<Sources> {
    const snapshot = getCurrentDbClientSnapshot();
    const lease = ports.sessionControlAdmission?.current();
    const hold = ports.inputQueue.profileHoldGeneration();
    if (!snapshot || !lease) unavailable('The account history writer is unavailable');
    if (opened?.snapshot === snapshot && opened.lease === lease && opened.hold === hold) return opened.sources;
    const previous = opened;
    const closed = previous && retire(previous);
    const quiet = retiring;
    const next: NonNullable<typeof opened> = { snapshot, lease, hold, sources: Promise.resolve(undefined as never) };
    next.sources = (async () => {
      await closed;
      await quiet;
      ports.taskWriteAdmission.assertWritable();
      const isolation = next.isolation = new HistoryWriteIsolation(path.join(lease.profile, 'history-write-isolation.db'));
      return openSessionHistoryForkSources({
        admission: { profile: lease.profile, current: () => ports.sessionControlAdmission?.current() ?? null },
        isolation, settledForks, runtime: historyRuntime,
        profileHoldGeneration: () => ports.inputQueue.profileHoldGeneration(),
        assertWritable: () => ports.taskWriteAdmission.assertWritable(),
        assertEmbeddedWriterQuiesced: () => {
          if (getCurrentDbClientSnapshot() !== snapshot) throwIpcError('OWNER_CHANGED', 'The session owner changed');
        },
        captureTaskAuthority(call) {
          let grant: NonNullable<ReturnType<SessionBranchServices['captureWave4']>>['scope'] | undefined;
          try { grant = ports.captureWave4(call as HostIpcHandlerContext)?.scope; } catch { grant = undefined; }
          if (!grant) throwIpcError('PERMISSION_DENIED', 'The document is no longer current');
          const scope = grant;
          return () => scope.assertCurrent();
        },
        historyDirectory, admitTarget: remote,
        publish: event => ports.eventHub.publish(event),
        log: ports.hostLog,
      });
    })();
    opened = next;
    watchHolds();
    next.sources.catch(() => {
      if (opened === next) {
        opened = undefined;
        unwatch();
      }
      retireInBackground(next);
    });
    return next.sources;
  }

  function admitWindow(request: HostIpcHandlerContext) {
    if (getDeviceLinkInvokeContext() || request.caller !== 'local' || !request.callerDocument
      || !request.registerReplyCheck || !request.assertCallerAuthorized)
      throwIpcError('PERMISSION_DENIED', 'Native document required');
    let grant: NonNullable<ReturnType<SessionBranchServices['captureWave4']>>['scope'] | undefined;
    try { grant = ports.captureWave4(request)?.scope; } catch { grant = undefined; }
    if (!grant) unavailable('Original session history writer unavailable');
    request.registerReplyCheck(() => {
      try { grant.assertCurrent(); return true; } catch { return false; }
    });
  }

  function created<T extends { id: string } | null | undefined>(request: HostIpcHandlerContext, session: T): T {
    request.assertCallerAuthorized?.();
    if (session?.id) ports.sessionDraftPorts.emitSessionCreated(session.id);
    return session;
  }

  return {
    async fork(request: HostIpcHandlerContext, args: readonly unknown[]) {
      admitWindow(request);
      const call = readForkCall(args);
      if (call.kind === 'capabilities') return { forkRequestVersion: 1, historyHandoff: false };
      const command: ForkRequest = call.kind === 'request' ? call.request : {
        version: 1, action: 'create', requestId: randomUUID(), sourceSessionId: call.source, messageClientId: call.message,
      };
      try {
        const receipt = await (await sources())['maker:fork'](request, command);
        if (call.kind === 'request') {
          if (receipt.session && command.action === 'create') created(request, receipt.session);
          return receipt;
        }
        if (receipt.state !== 'complete' || !receipt.session) throwIpcError('RESULT_UNKNOWN', 'Fork outcome is unknown');
        return created(request, receipt.session);
      } catch (error) {
        throw forkRequestIpcError(error, code => ports.hostLog.warn('fork request failed', { code }));
      }
    },
    async sideChat(request: HostIpcHandlerContext, args: readonly unknown[]) {
      admitWindow(request);
      const { parent, child } = readSideChatCall(args);
      try {
        return created(request, await (await sources())['maker:side-chat:v1'](request, parent, child));
      } catch (error) {
        return sideChatError(error);
      }
    },
    async forkStripEncrypted(request: HostIpcHandlerContext, args: readonly unknown[]) {
      admitWindow(request);
      if (args.length !== 1) throwIpcError('INVALID_PARAMS', 'Invalid fork request');
      const source = identifier(args[0], 'sourceSessionId');
      return created(request, await (await sources())['maker:fork-strip-encrypted'](request, source));
    },
    async close() {
      const previous = opened;
      opened = undefined;
      unwatch();
      if (previous) await retire(previous);
      await retiring;
    },
  };
}
