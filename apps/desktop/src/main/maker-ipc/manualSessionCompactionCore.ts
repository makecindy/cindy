import type { AgentEvent, ManualCompactReading, ManualCompactResult, Session } from '@cindy/maker-core';
import { isRemoteAgentDeviceSource } from '../../shared/providerShare.js';
import { withRehydrateCloseSuppressed } from '../maker-host/rehydrateCloseSuppression.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export class NativeSessionUnrecoverableError extends Error {
  constructor(readonly sdkSessionId: string, options?: ErrorOptions) {
    super('The native session cannot be recovered', options);
  }
}

export interface AcpCompactionRow {
  status: string;
  remoteHostId: string | null;
  agentDeviceId: string | null;
  sdkSessionId: string | null;
  contextTokens: number | null;
  contextWindow?: number | null;
}

export interface AcpCompactableSession {
  agentKind: string;
  isTurnRunning(): boolean;
  compactSession(instructions?: string, beforeDispatch?: () => Promise<void>, reading?: ManualCompactReading): Promise<ManualCompactResult>;
  onEvent?(listener: (event: AgentEvent) => void): () => void;
}

export interface AcpNativeCompactionDeps {
  restorePolicy?: 'host';
  readRow(sessionId: string): Promise<AcpCompactionRow | undefined>;
  getLive(sessionId: string): AcpCompactableSession | undefined;
  hasPendingHandoff(sessionId: string): Promise<boolean>;
  restore(sessionId: string): Promise<AcpCompactableSession | null>;
  release(sessionId: string): Promise<void>;
  log: { info(message: string, fields?: Record<string, unknown>): void; warn(message: string, fields?: Record<string, unknown>): void };
}

function isManualCompactUnsupported(error: unknown): boolean {
  return error instanceof Error && error.name === 'NotSupportedError'
    && (error as { capability?: unknown }).capability === 'manualCompact';
}

const ACP_COMPACTION_EVENT_WAIT_MS = 5_000;

function watchCompactionCompletion(
  session: AcpCompactableSession,
  onTimeout: () => void,
): { wait(): Promise<void>; dispose(): void } {
  let boundarySeen = false;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => { resolveDone = resolve; });
  const finish = (timedOut: boolean): void => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    if (timedOut) onTimeout();
    resolveDone();
  };
  const unsubscribe = session.onEvent!((event) => {
    if (settled) return;
    if (event.type === 'compact_boundary'
      && (event.data as { trigger?: unknown } | null)?.trigger === 'manual') {
      boundarySeen = true;
    } else if (boundarySeen && event.type === 'status') {
      const data = event.data as { isRunning?: unknown; status?: unknown } | null;
      if (data?.isRunning === false && data?.status === 'Done') finish(false);
    }
  });
  return {
    wait() {
      if (!settled) timer = setTimeout(() => finish(true), ACP_COMPACTION_EVENT_WAIT_MS);
      return done;
    },
    dispose() {
      unsubscribe();
      if (!settled) {
        settled = true;
        if (timer) clearTimeout(timer);
        resolveDone();
      }
    },
  };
}

function savedCompactionReading(row: AcpCompactionRow): ManualCompactReading | undefined {
  const contextTokens = typeof row.contextTokens === 'number' && Number.isFinite(row.contextTokens) && row.contextTokens > 0
    ? Math.floor(row.contextTokens) : undefined;
  const contextWindow = typeof row.contextWindow === 'number' && Number.isFinite(row.contextWindow) && row.contextWindow > 0
    ? Math.floor(row.contextWindow) : undefined;
  if (contextTokens === undefined && contextWindow === undefined) return undefined;
  return {
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
}

export async function compactAcpSessionNatively(
  sessionId: string,
  instructions: string | undefined,
  hooks: {
    beforeMutation?: () => Promise<void>;
    beforeDelivery?: () => Promise<void>;
    beforeRemoteDelivery?: () => Promise<void>;
  },
  deps: AcpNativeCompactionDeps,
): Promise<{ result: ManualCompactResult } | null> {
  const row = await deps.readRow(sessionId);
  const remote = !!row?.agentDeviceId;
  if (!row || row.status !== 'active' || row.remoteHostId
    || (remote && (deps.restorePolicy === 'host' || !isRemoteAgentDeviceSource(row.agentDeviceId)))) {
    if (deps.restorePolicy === 'host') throwIpcError(row ? 'PRECONDITION_FAILED' : 'NOT_FOUND', 'Task unavailable for local compaction');
    return null;
  }
  const live = deps.getLive(sessionId);
  if (live?.isTurnRunning()) {
    if (deps.restorePolicy === 'host') throwIpcError('PRECONDITION_FAILED', 'Task is running');
    return null;
  }
  if (await deps.hasPendingHandoff(sessionId)) return null;
  if (!live && (!row.sdkSessionId || row.sdkSessionId === '<pending>')) return null;

  let session: AcpCompactableSession | null;
  try {
    session = await deps.restore(sessionId);
  } catch (error) {
    if (remote || (deps.restorePolicy === 'host' && !(error instanceof NativeSessionUnrecoverableError &&
        error.sdkSessionId === row.sdkSessionId))) {
      try { await deps.release(sessionId); } finally { throw error; }
    }
    deps.log.warn('plugin engine compaction: native session not restored; rebuilding from the handoff', {
      sessionId, error: error instanceof Error ? error.message : String(error),
    });
    await deps.release(sessionId);
    return null;
  }
  let completionWatch: ReturnType<typeof watchCompactionCompletion> | undefined;
  try {
    if (deps.restorePolicy === 'host' && session?.agentKind !== 'acp') {
      throwIpcError('PRECONDITION_FAILED', 'The native session restore result is unknown');
    }
    if (session?.agentKind !== 'acp') return null;
    await hooks.beforeMutation?.();
    if (!live && deps.restorePolicy !== 'host' && session.onEvent) {
      completionWatch = watchCompactionCompletion(session, () => {
        deps.log.warn('plugin engine compaction: completion events did not arrive before release', { sessionId });
      });
    }
    let result: ManualCompactResult;
    const reading = !live && deps.restorePolicy !== 'host' ? savedCompactionReading(row) : undefined;
    const beforeDispatch = remote ? hooks.beforeRemoteDelivery ?? hooks.beforeDelivery : hooks.beforeDelivery;
    try {
      result = reading
        ? await session.compactSession(instructions, beforeDispatch, reading)
        : await session.compactSession(instructions, beforeDispatch);
    } catch (error) {
      if (isManualCompactUnsupported(error)) {
        if (remote) throwIpcError('UNSUPPORTED_CAPABILITY', 'This plugin engine does not offer native compaction');
        return null;
      }
      if ((error as { code?: unknown } | null)?.code === 'UNSUPPORTED_CAPABILITY') {
        throwIpcError('UNSUPPORTED_CAPABILITY', (error as Error).message);
      }
      throw error;
    }
    if (completionWatch && !result.noop) await completionWatch.wait();
    deps.log.info('plugin engine compacted in its own session', { sessionId, ...result });
    const savedBefore = row.contextTokens && row.contextTokens > 0 ? row.contextTokens : undefined;
    return { result: !result.noop && result.tokensBefore === undefined && savedBefore !== undefined
      ? { ...result, tokensBefore: savedBefore }
      : result };
  } finally {
    completionWatch?.dispose();
    await deps.release(sessionId);
  }
}

export interface ManualCompactionRow extends AcpCompactionRow {
  agentKind: string;
  model: string | null;
  providerId: string | null;
  clearedAt: number | null;
  contextWindow: number | null;
}

export interface ManualHandoff {
  pending(): Promise<boolean>;
  generation(): number;
  rebuild(row: ManualCompactionRow, usage: ReturnType<Session['getUsageSnapshot']> | undefined,
    generation: number, instructions: string | undefined, close: () => Promise<void>, check: () => void,
    reply: () => void): Promise<ManualCompactResult>;
}

export interface ManualCompactionPorts {
  session(): Session | undefined;
  binding(): unknown;
  hasPending(): boolean;
  restore(observer: {
    assertStartCurrent(): void;
    onCreated(session: Session): void;
    beforeListen(session: Session): void;
    afterListen(): void;
  }): Promise<Session>;
  close(session: Session): Promise<'closed' | 'deferred' | void>;
  isFailedRuntimeRefresh?(session: Session): boolean;
  assertReply(): void;
  assertWrite(): void;
  beforeMutation(): Promise<void>;
  beforeDispatch(): Promise<void>;
  handoff?: ManualHandoff;
  log: AcpNativeCompactionDeps['log'];
}

export async function runManualSessionCompaction(id: string, instructions: string | undefined, row: ManualCompactionRow,
  ports: ManualCompactionPorts): Promise<ManualCompactResult> {
  ports.assertWrite();
  if (row.status !== 'active' || row.agentDeviceId || row.remoteHostId) throwIpcError('PRECONDITION_FAILED', 'Task is not active on this Host');
  let session = ports.session();
  let generation = session?.getTurnGeneration?.();
  let binding = ports.binding();
  let created: Session | undefined;
  let closed = false;
  const retryFailedClose = session !== undefined && ports.isFailedRuntimeRefresh?.(session) === true;
  const handoffGeneration = ports.handoff?.generation();
  const identity = () => ports.session() === (closed ? undefined : session)
    && generation === session?.getTurnGeneration?.() && ports.binding() === binding;
  const check = () => {
    ports.assertWrite();
    if (!identity() || ports.hasPending() || ports.handoff?.generation() !== handoffGeneration)
      throwIpcError('PRECONDITION_FAILED', 'The active task or pending interaction changed');
  };
  const beforeMutation = async () => { await ports.beforeMutation(); check(); };
  const dispatch = Object.assign(async () => { await ports.beforeDispatch(); check(); }, { assertCurrent: check });
  const restore = async () => {
    if (session) return session;
    const live = await ports.restore({
      assertStartCurrent: check,
      onCreated(value) {
        created = session = value;
        generation = value.getTurnGeneration();
        binding = ports.binding();
      },
      beforeListen(value) {
        if (!session) {
          session = value;
          generation = value.getTurnGeneration();
        }
        check();
      },
      afterListen() { binding = ports.binding(); },
    });
    check();
    return live;
  };
  const close = async () => {
    check();
    if (closed || !session) return;
    if (generation === undefined || session.isTurnRunning() || await session.hasLiveBackgroundWork())
      throwIpcError('PRECONDITION_FAILED', 'The task is busy');
    check();
    const result = await withRehydrateCloseSuppressed(id, () => ports.close(session!));
    if (result !== 'closed' || ports.session() || (ports.binding() && binding !== ports.binding()))
      throwIpcError('PRECONDITION_FAILED', 'Could not close the original task');
    binding = ports.binding();
    closed = true;
    check();
  };
  await beforeMutation();
  try {
    if (row.agentKind === 'acp' && ports.handoff) {
      const handoff = ports.handoff;
      if (handoffGeneration === undefined) throwIpcError('UNSUPPORTED_CAPABILITY', 'Manual handoff is unavailable');
      if (!retryFailedClose) {
        const native = await compactAcpSessionNatively(id, instructions, { beforeMutation, beforeDelivery: dispatch }, {
          restorePolicy: 'host', readRow: async () => row, getLive: () => session,
          hasPendingHandoff: handoff.pending, restore, release: async () => {}, log: ports.log,
        });
        if (native) { ports.assertReply(); return native.result; }
      }
      check();
      if (!retryFailedClose && await handoff.pending()) { ports.assertReply(); return { noop: true }; }
      await beforeMutation();
      return await handoff.rebuild(row, session?.getUsageSnapshot(), handoffGeneration, instructions, close, check, () => {
        ports.assertReply();
        if (!identity() || ports.handoff?.generation() !== handoffGeneration)
          throwIpcError('PRECONDITION_FAILED', 'The completed handoff has been superseded');
      });
    }
    if (row.agentKind !== 'acp') throwIpcError('UNSUPPORTED_CAPABILITY', 'This engine does not confirm the final history write');
    const live = await restore();
    if (!live.capabilities.manualCompact?.supported) throwIpcError('UNSUPPORTED_CAPABILITY', 'This agent does not support manual context compaction');
    await beforeMutation();
    const result = await live.compactSession(instructions, dispatch);
    ports.assertReply();
    return result;
  } finally {
    if (created && !closed && identity() && generation !== undefined && !ports.hasPending()
      && !created.isTurnRunning() && !await created.hasLiveBackgroundWork() && identity() && !ports.hasPending()) {
      await withRehydrateCloseSuppressed(id, () => ports.close(created!));
    }
  }
}
