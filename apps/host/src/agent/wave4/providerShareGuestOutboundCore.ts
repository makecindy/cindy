import { providerShareHostPeer, type RemoteAgentErrorInfo } from '@cindy/device-link';
import { RemoteAgentPoller, type RemoteAgentInvoke } from '../../../../desktop/src/main/remote-agent/controller/poller.js';
import {
  RemoteAgentRunClient, remoteAgentLinkError, type RemoteAgentRunHandlers,
} from '../../../../desktop/src/main/remote-agent/controller/runClient.js';
import type { ShareExecutorGrant, ShareExecutorLinkTarget } from './providerShareExecutorLinkContract.js';

type Unsubscribe = () => void;
type EngineKind = Parameters<RemoteAgentRunClient['open']>[0];

export interface ShareOutboundAccess {
  readonly shareId: string;
  readonly memberId: string;
  readonly hostDeviceId: string;
  readonly accessEpoch: number;
  assertCurrent(): void;
}

export interface ShareOutboundReply {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: { code?: string; message?: string };
}

export interface ShareOutboundSendOptions {
  beforeDispatch(): void;
  preSend(): void;
  readonly cancelBeforeWrite: AbortSignal;
  onRequestWritten(): void;
}

export interface ShareOutboundExecutorPort {
  authorization(sessionId: string, memberKey: string): ShareExecutorGrant | null;
  send(target: ShareExecutorLinkTarget, args: unknown[], options: ShareOutboundSendOptions): Promise<ShareOutboundReply>;
}

export interface ShareOutboundPorts {
  current(): boolean;
  capture(shareId: string): ShareOutboundAccess;
  connectionStamp(wirePeer: string): string | null;
  send(wirePeer: string, args: unknown[], options: ShareOutboundSendOptions): Promise<ShareOutboundReply>;
  onInvalidated(listener: () => void): Unsubscribe;
  readonly executor?: ShareOutboundExecutorPort;
  newId(): string;
  readonly log?: { warn(message: string, meta?: Record<string, unknown>): void };
}

export interface ShareOutboundStart {
  readonly shareId: string;
  readonly sessionId: string;
  readonly memberKey?: string;
  readonly agentKind: EngineKind;
  readonly payload: unknown;
  readonly handlers: Pick<RemoteAgentRunHandlers, 'onEvent' | 'onState' | 'onClosed' | 'onWs' | 'onRequest'>;
}

export interface ShareOutboundRun {
  readonly runId: string;
  readonly shareId: string;
  readonly generation: number;
  readonly opened: Record<string, unknown>;
}

export interface ShareOutboundTransportInput {
  readonly shareId: string;
  readonly sessionId: string;
  readonly memberKey?: string;
}

export interface ShareOutboundTransport {
  readonly shareId: string;
  readonly sessionId: string;
  readonly memberKey?: string;
  readonly wirePeer: string;
  readonly executorDeviceId: string;
  readonly runsOnOwner: boolean;
  readonly generation: number;
  readonly signal: AbortSignal;
  readonly invoke: RemoteAgentInvoke;
  readonly poller: RemoteAgentPoller;
  check(): void;
  alive(): boolean;
  setActiveCheck(check: (() => boolean) | null): void;
  onInvalid(listener: (reason: Error) => void): Unsubscribe;
  release(reason?: string): void;
}

const UNAVAILABLE = 'PROVIDER_SHARE_OUTBOUND_UNAVAILABLE';
const REPLAY = 'PROVIDER_SHARE_OUTBOUND_REPLAY_REFUSED';
const CONTRACT = 'PROVIDER_SHARE_OUTBOUND_LINK_CONTRACT';

function outboundError(code: string, message: string, closeReason?: string): Error {
  return Object.assign(new Error(`[REMOTE_AGENT_UNAVAILABLE] ${message}`), { code, ...(closeReason ? { closeReason } : {}) });
}

function closeReasonOf(error: unknown): string {
  const reason = (error as { closeReason?: unknown } | null)?.closeReason;
  return typeof reason === 'string' && reason ? reason : 'share-access-changed';
}

function stoppedError(): Error {
  return new DOMException('The shared conversation was stopped before it reached the other computer.', 'AbortError');
}

function cancelledSendError(): Error {
  return new DOMException('The message was cancelled before delivery to the other computer.', 'AbortError');
}

function replayKey(args: unknown[]): string | null {
  const request = args[0] as { op?: unknown; runId?: unknown; callId?: unknown } | undefined;
  if (args.length !== 1 || !request || typeof request !== 'object') return null;
  if (request.op === 'open' && typeof request.runId === 'string') return JSON.stringify(['open', request.runId]);
  if (request.op === 'call' && typeof request.runId === 'string' && typeof request.callId === 'string') {
    return JSON.stringify(['call', request.runId, request.callId]);
  }
  return null;
}

interface Connection {
  readonly shareId: string;
  readonly wirePeer: string;
  readonly executorDeviceId: string;
  readonly runsOnOwner: boolean;
  readonly generation: number;
  readonly signal: AbortSignal;
  readonly poller: RemoteAgentPoller;
  check(): void;
  alive(): boolean;
  sent(args: unknown[]): boolean;
  invalidate(reason: Error): void;
  onInvalid(listener: (reason: Error) => void): Unsubscribe;
}

interface Entry {
  readonly sessionId: string;
  readonly memberKey?: string;
  readonly runId: string;
  readonly connection: Connection;
  readonly client: RemoteAgentRunClient;
  readonly stop: AbortController;
  state: 'opening' | 'open' | 'stopping' | 'closed';
  stopping: Promise<void> | null;
  closedNotified: boolean;
  readonly unwritten: Set<AbortController>;
  release(): void;
}

interface TransportEntry {
  readonly sessionId: string;
  readonly memberKey?: string;
  readonly connection: Connection;
  released: boolean;
  activeCheck: (() => boolean) | null;
  release(reason?: string): void;
  fail(reason: Error): void;
}

export function createProviderShareGuestOutboundCore(ports: ShareOutboundPorts) {
  let generations = 0;
  let disposed = false;
  const connections = new Map<string, Connection>();
  const entries = new Map<string, Entry>();
  const transports = new Map<string, TransportEntry>();

  function connect(input: Pick<ShareOutboundStart, 'shareId' | 'sessionId' | 'memberKey'>): Connection {
    const { shareId } = input;
    if (disposed) throw outboundError(UNAVAILABLE, 'shared provider outbound was disposed');
    const executor = ports.executor;
    if (executor && (typeof input.memberKey !== 'string' || !input.memberKey)) {
      throw outboundError(UNAVAILABLE, 'the shared conversation has no member');
    }
    const cacheKey = executor ? JSON.stringify([input.sessionId, input.memberKey, shareId]) : shareId;
    const cached = connections.get(cacheKey);
    if (cached && cached.shareId === shareId && cached.alive()) return cached;
    if (!ports.current()) throw outboundError(UNAVAILABLE, 'shared provider access is unavailable on this computer');
    const access = ports.capture(shareId);
    if (access.shareId !== shareId) throw outboundError(UNAVAILABLE, 'shared provider access changed');
    const grant = executor ? executor.authorization(input.sessionId, input.memberKey!) : null;
    if (executor && (!grant || grant.phase !== 'granted' || grant.shareId !== shareId || grant.sessionId !== input.sessionId
      || grant.memberKey !== input.memberKey || grant.hostDeviceId !== access.hostDeviceId
      || grant.executorPeer !== providerShareHostPeer(shareId, grant.executorDeviceId))) {
      throw outboundError(UNAVAILABLE, 'the shared task has no current executor on this computer', 'share-access-changed');
    }
    const wirePeer = grant ? grant.executorPeer : providerShareHostPeer(shareId, access.hostDeviceId);
    const executorDeviceId = grant ? grant.executorDeviceId : access.hostDeviceId;
    const runsOnOwner = grant ? grant.runsOnOwner === true : true;
    const generation = ++generations;
    const abort = new AbortController();
    const listeners = new Set<(reason: Error) => void>();
    const written = new Set<string>();
    let pinned: string | undefined;
    let connection: Connection | undefined;
    let offInvalidated: Unsubscribe | undefined;
    const invalidate = (reason: Error) => {
      if (abort.signal.aborted) return;
      abort.abort(reason);
      if (connection && connections.get(cacheKey) === connection) connections.delete(cacheKey);
      offInvalidated?.();
      for (const listener of [...listeners]) {
        try { listener(reason); } catch { }
      }
      listeners.clear();
    };
    const check = () => {
      if (abort.signal.aborted) throw abort.signal.reason as Error;
      let failure: unknown = null;
      try {
        if (!ports.current()) failure = outboundError(UNAVAILABLE, 'shared provider access is unavailable on this computer');
        else {
          access.assertCurrent();
          grant?.assertCurrent();
        }
      } catch (error) {
        failure = error;
      }
      if (failure) {
        const reason = outboundError(UNAVAILABLE, 'shared provider access changed', closeReasonOf(failure));
        invalidate(reason);
        throw reason;
      }
    };
    const checkLink = () => {
      check();
      const stamp = ports.connectionStamp(wirePeer);
      if (stamp === null || (pinned !== undefined && stamp !== pinned)) {
        const reason = outboundError(UNAVAILABLE, 'shared provider connection changed');
        invalidate(reason);
        throw reason;
      }
      pinned ??= stamp;
    };
    const invoke: RemoteAgentInvoke = async (args, options) => {
      check();
      const key = replayKey(args);
      if (key && written.has(key)) throw outboundError(REPLAY, 'the request was already sent to the other computer');
      const cancel = options?.cancelBeforeWrite ? AbortSignal.any([options.cancelBeforeWrite, abort.signal]) : abort.signal;
      let presented = 0;
      let claimed = false;
      let writes = 0;
      let reply: ShareOutboundReply;
      const breach = () => {
        const reason = outboundError(CONTRACT, presented === 0
          ? 'the link wrote the request without calling preSend' : 'the link wrote the same request more than once');
        invalidate(reason);
        return reason;
      };
      try {
        const sendOptions: ShareOutboundSendOptions = {
          beforeDispatch() {
            options?.beforeDispatch?.();
            check();
          },
          preSend() {
            presented++;
            options?.preSend?.();
            cancel.throwIfAborted();
            checkLink();
            if (key && !claimed) {
              if (written.has(key)) throw outboundError(REPLAY, 'the request was already sent to the other computer');
              written.add(key);
              claimed = true;
            }
          },
          cancelBeforeWrite: cancel,
          onRequestWritten() {
            writes++;
            if (writes > 1) return;
            options?.onRequestWritten?.();
          },
        };
        reply = await (grant && executor
          ? executor.send(Object.freeze({ role: 'executor', shareId, wirePeer, grant }), args, sendOptions)
          : ports.send(wirePeer, args, sendOptions));
      } catch (error) {
        if (writes > 1 || (writes > 0 && presented === 0)) throw breach();
        if (abort.signal.aborted) throw abort.signal.reason as Error;
        if (error instanceof Error && error.name === 'AbortError') throw error;
        throw remoteAgentLinkError(error, wirePeer);
      }
      if (presented === 0 || writes > 1) throw breach();
      checkLink();
      if (reply.ok) return reply.result;
      throw remoteAgentLinkError(reply.error ?? {}, wirePeer);
    };
    const raw = new RemoteAgentPoller(invoke, ports.log);
    const admission = { current: check, admit: check };
    const poller = new Proxy(raw, {
      get(target, property) {
        if (property === 'register') {
          return (run: Parameters<RemoteAgentPoller['register']>[0]) => {
            check();
            target.register(run, admission);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const probe = () => {
      try { check(); } catch { }
    };
    const created: Connection = {
      shareId, wirePeer, executorDeviceId, runsOnOwner, generation, signal: abort.signal, poller, check,
      alive: () => {
        try { check(); return true; } catch { return false; }
      },
      invalidate,
      sent(args) {
        const key = replayKey(args);
        return !!key && written.has(key);
      },
      onInvalid(listener) {
        if (abort.signal.aborted) {
          listener(abort.signal.reason as Error);
          return () => {};
        }
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    };
    connection = created;
    const off = ports.onInvalidated(probe);
    if (abort.signal.aborted) off();
    else offInvalidated = off;
    check();
    connections.set(cacheKey, created);
    return created;
  }

  function finish(entry: Entry, reason: string) {
    if (entry.state === 'closed') return;
    entry.state = 'closed';
    cancelUnwritten(entry);
    entry.release();
    if (entries.get(entry.sessionId) === entry) entries.delete(entry.sessionId);
    if (!entry.client.isClosed) entry.client.abandon(reason);
  }

  function cancelUnwritten(entry: Entry) {
    const gates = [...entry.unwritten];
    entry.unwritten.clear();
    for (const gate of gates) gate.abort(cancelledSendError());
  }

  function notifyClosed(entry: Entry, handlers: ShareOutboundStart['handlers'], reason: string, error?: RemoteAgentErrorInfo) {
    if (entry.closedNotified) return;
    entry.closedNotified = true;
    try { handlers.onClosed(reason, error); } catch { }
  }

  async function start(input: ShareOutboundStart): Promise<ShareOutboundRun> {
    if (entries.has(input.sessionId) || transports.has(input.sessionId)) {
      throw outboundError(UNAVAILABLE, 'the shared conversation is already running');
    }
    const connection = connect(input);
    const runId = ports.newId();
    const stop = new AbortController();
    let entry: Entry | undefined;
    const live = () => !!entry && entry.state !== 'closed' && !connection.signal.aborted;
    const handlers: RemoteAgentRunHandlers = {
      onEvent(event) { if (live()) input.handlers.onEvent(event); },
      onState(state) { if (live()) input.handlers.onState(state); },
      onWs(item) { if (live()) input.handlers.onWs(item); },
      onRequest(request, signal) {
        if (!live()) return Promise.reject(outboundError(UNAVAILABLE, 'shared provider access changed'));
        return input.handlers.onRequest(request, signal);
      },
      onClosed(reason, error) {
        if (!entry) return;
        finish(entry, reason);
        notifyClosed(entry, input.handlers, reason, error);
      },
    };
    const client = new RemoteAgentRunClient(runId, connection.poller, handlers, ports.newId, ports.log);
    const created: Entry = {
      sessionId: input.sessionId, ...(input.memberKey !== undefined ? { memberKey: input.memberKey } : {}),
      runId, connection, client, stop,
      state: 'opening', stopping: null, closedNotified: false, unwritten: new Set(), release: () => {},
    };
    entry = created;
    created.release = connection.onInvalid(reason => {
      const closeReason = closeReasonOf(reason);
      notifyClosed(created, input.handlers, closeReason, { code: 'REMOTE_AGENT_UNAVAILABLE', message: 'shared provider access changed' });
      finish(created, closeReason);
    });
    entries.set(input.sessionId, created);
    const requireActive = () => {
      stop.signal.throwIfAborted();
      connection.check();
    };
    const guard = {
      signal: AbortSignal.any([stop.signal, connection.signal]),
      assertCurrent: requireActive,
    };
    try {
      const opened = await client.open(input.agentKind, input.payload, requireActive, undefined, true, guard);
      connection.check();
      if (created.state === 'closed') throw stoppedError();
      if (stop.signal.aborted) {
        created.state = 'stopping';
        created.closedNotified = true;
        await stopEntry(created).catch(() => undefined);
        await client.close('close', 'navigation').catch(() => undefined);
        finish(created, 'share-stopped-during-start');
        throw stoppedError();
      }
      created.state = 'open';
      return { runId, shareId: input.shareId, generation: connection.generation, opened };
    } catch (error) {
      if (created.state === 'opening') {
        created.closedNotified = true;
        finish(created, 'share-start-failed');
      }
      if (stop.signal.aborted) throw stoppedError();
      throw error;
    }
  }

  function active(sessionId: string, runId?: string): Entry {
    const entry = entries.get(sessionId);
    if (!entry || entry.state !== 'open' || (runId !== undefined && entry.runId !== runId)) {
      throw outboundError(UNAVAILABLE, 'the shared conversation is no longer running');
    }
    entry.connection.check();
    return entry;
  }

  async function send(sessionId: string, args: unknown[], options: { runId?: string; signal?: AbortSignal } = {}) {
    const entry = active(sessionId, options.runId);
    const gate = new AbortController();
    entry.unwritten.add(gate);
    const signal = AbortSignal.any([gate.signal, entry.connection.signal, ...(options.signal ? [options.signal] : [])]);
    try {
      return await entry.client.callWithId(ports.newId(), 'send', args, signal, () => entry.connection.check(), undefined, true,
        () => { entry.unwritten.delete(gate); });
    } finally {
      entry.unwritten.delete(gate);
    }
  }

  function stopEntry(entry: Entry): Promise<void> {
    if (entry.stopping) return entry.stopping;
    entry.stopping = (async () => {
      try {
        entry.connection.check();
      } catch {
        return;
      }
      await entry.client.callWithId(ports.newId(), 'abort', [], entry.connection.signal,
        () => entry.connection.check(), undefined, true);
    })().finally(() => { entry.stopping = null; });
    return entry.stopping;
  }

  async function stop(sessionId: string): Promise<'not-running' | 'cancelled' | 'stopping' | 'stopped' | 'local-only'> {
    const entry = entries.get(sessionId);
    if (!entry || entry.state === 'closed') return 'not-running';
    if (entry.state === 'stopping') return 'stopping';
    if (entry.state === 'opening') {
      const written = entry.connection.sent([{ op: 'open', runId: entry.runId }]);
      entry.stop.abort(stoppedError());
      return written ? 'stopping' : 'cancelled';
    }
    if (!entry.connection.alive()) {
      finish(entry, 'share-access-changed');
      return 'local-only';
    }
    cancelUnwritten(entry);
    await stopEntry(entry);
    return 'stopped';
  }

  async function close(sessionId: string, reason: Parameters<RemoteAgentRunClient['close']>[1] = 'navigation') {
    const entry = entries.get(sessionId);
    if (!entry || entry.state === 'closed') return;
    if (entry.state === 'opening' || entry.state === 'stopping' || !entry.connection.alive()) {
      finish(entry, 'share-closed-locally');
      return;
    }
    try {
      await entry.client.close('close', reason);
    } finally {
      finish(entry, 'closed');
    }
  }

  function acquireTransport(input: ShareOutboundTransportInput): ShareOutboundTransport {
    if (disposed) throw outboundError(UNAVAILABLE, 'shared provider outbound was disposed');
    if (entries.has(input.sessionId) || transports.has(input.sessionId)) {
      throw outboundError(UNAVAILABLE, 'the shared conversation is already running');
    }
    const connection = connect(input);
    const leaseAbort = new AbortController();
    const signal = AbortSignal.any([connection.signal, leaseAbort.signal]);
    const listeners = new Set<(reason: Error) => void>();
    const unwritten = new Set<AbortController>();
    let offConnection: Unsubscribe = () => {};
    let record: TransportEntry;
    const assertHeld = () => {
      if (record.released || leaseAbort.signal.aborted) {
        throw leaseAbort.signal.reason instanceof Error
          ? leaseAbort.signal.reason
          : outboundError(UNAVAILABLE, 'the shared transport was released');
      }
      connection.check();
    };
    const teardown = (reason: Error, notify: boolean) => {
      if (record.released) return;
      record.released = true;
      offConnection();
      if (transports.get(input.sessionId) === record) transports.delete(input.sessionId);
      const gates = [...unwritten];
      unwritten.clear();
      for (const gate of gates) gate.abort(cancelledSendError());
      if (!leaseAbort.signal.aborted) leaseAbort.abort(reason);
      if (notify) {
        for (const listener of [...listeners]) {
          try { listener(reason); } catch { }
        }
      }
      listeners.clear();
    };
    record = {
      sessionId: input.sessionId,
      ...(input.memberKey !== undefined ? { memberKey: input.memberKey } : {}),
      connection,
      released: false,
      activeCheck: null,
      release(reason = 'shared transport released') {
        teardown(outboundError(UNAVAILABLE, reason), false);
      },
      fail(reason: Error) {
        teardown(reason, true);
      },
    };
    transports.set(input.sessionId, record);
    offConnection = connection.onInvalid(reason => record.fail(reason));
    const invoke: RemoteAgentInvoke = async (args, options) => {
      assertHeld();
      const gate = new AbortController();
      unwritten.add(gate);
      const cancel = AbortSignal.any([
        gate.signal,
        leaseAbort.signal,
        ...(options?.cancelBeforeWrite ? [options.cancelBeforeWrite] : []),
      ]);
      try {
        return await connection.poller.invoke(args, {
          ...options,
          beforeDispatch() {
            assertHeld();
            options?.beforeDispatch?.();
          },
          preSend() {
            assertHeld();
            options?.preSend?.();
          },
          cancelBeforeWrite: cancel,
          onRequestWritten() {
            unwritten.delete(gate);
            options?.onRequestWritten?.();
          },
        });
      } finally {
        unwritten.delete(gate);
      }
    };
    const rawPoller = new RemoteAgentPoller(invoke, ports.log);
    const admission = { current: assertHeld, admit: assertHeld };
    const poller = new Proxy(rawPoller, {
      get(target, property) {
        if (property === 'register') {
          return (run: Parameters<RemoteAgentPoller['register']>[0]) => {
            assertHeld();
            target.register(run, admission);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return {
      shareId: connection.shareId,
      sessionId: input.sessionId,
      ...(input.memberKey !== undefined ? { memberKey: input.memberKey } : {}),
      wirePeer: connection.wirePeer,
      executorDeviceId: connection.executorDeviceId,
      runsOnOwner: connection.runsOnOwner,
      generation: connection.generation,
      signal,
      invoke,
      poller,
      check: assertHeld,
      alive: () => {
        try { assertHeld(); return true; } catch { return false; }
      },
      setActiveCheck(check) {
        record.activeCheck = check;
      },
      onInvalid(listener) {
        if (record.released || connection.signal.aborted) {
          if (connection.signal.aborted) {
            listener(connection.signal.reason as Error);
          }
          return () => {};
        }
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      release(reason) {
        record.release(reason);
      },
    };
  }

  function dispose(reason = 'share-outbound-disposed') {
    disposed = true;
    const error = outboundError(UNAVAILABLE, reason);
    for (const entry of [...entries.values()]) finish(entry, reason);
    for (const connection of [...connections.values()]) connection.invalidate(error);
    for (const transport of [...transports.values()]) transport.fail(error);
  }

  function isActive(sessionId: string, memberKey?: string): boolean {
    const entry = entries.get(sessionId);
    if (entry) {
      const open = entry.state === 'opening' || entry.state === 'open' || entry.state === 'stopping';
      return open && (memberKey === undefined || entry.memberKey === memberKey);
    }
    const transport = transports.get(sessionId);
    if (!transport || transport.released || transport.connection.signal.aborted) return false;
    if (memberKey !== undefined && transport.memberKey !== memberKey) return false;
    try {
      return transport.activeCheck ? transport.activeCheck() === true : true;
    } catch {
      return false;
    }
  }

  return {
    start, send, stop, close, dispose, acquireTransport,
    disposed: () => disposed,
    running: (sessionId: string) => entries.get(sessionId)?.state === 'open',
    active: isActive,
    connectionGeneration: (shareId: string) => connections.get(shareId)?.generation ?? null,
  };
}

export type ProviderShareGuestOutbound = ReturnType<typeof createProviderShareGuestOutboundCore>;
