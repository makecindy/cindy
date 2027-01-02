import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { createHistoryReadRuntime, type HistoryReadExecutor, type HistoryReadRuntimePorts } from './historyReadRuntime.js';

export const SESSION_HISTORY_READ_CHANNELS = ['maker:get-session-tree', 'maker:rewind:preview'] as const;

export type SessionHistoryReadChannel = typeof SESSION_HISTORY_READ_CHANNELS[number];

export function isSessionHistoryReadChannel(name: string): name is SessionHistoryReadChannel {
  return (SESSION_HISTORY_READ_CHANNELS as readonly string[]).includes(name);
}

export interface SessionHistoryExecutor extends HistoryReadExecutor {
  readSession: HistoryReadRuntimePorts['readSession'];
}

export interface SessionHistoryReadPorts extends Omit<HistoryReadRuntimePorts, 'isDocumentCurrent' | 'isReplyTransportCurrent' | 'executor' | 'readSession'> {
  executor(): SessionHistoryExecutor | null;
}

export interface SessionHistoryCall {
  readonly request: HostIpcHandlerContext;
  readonly document: string;
  readonly signal: AbortSignal;
  assertCurrent(): void;
}

export function createSessionHistoryReads(ports: SessionHistoryReadPorts) {
  const callsByRequest = new WeakMap<HostIpcHandlerContext, SessionHistoryCall>();
  const runtime = createHistoryReadRuntime({
    ...ports,
    executor: () => ports.executor(),
    async readSession(id) {
      const executor = ports.executor();
      if (!executor) throwIpcError('UNSUPPORTED_CAPABILITY', 'Guarded local task history unavailable');
      return executor.readSession(id);
    },
    isDocumentCurrent(document, ctx) {
      const call = callsByRequest.get(ctx);
      if (!call || call.document !== document || call.signal.aborted) return false;
      try { call.assertCurrent(); return true; } catch { return false; }
    },
    isReplyTransportCurrent(document, ctx) {
      const call = callsByRequest.get(ctx);
      if (!call || call.document !== document || call.request.signal.aborted) return false;
      try { call.request.assertCallerAuthorized?.(); return true; } catch { return false; }
    },
  });
  return function read(channel: SessionHistoryReadChannel, args: readonly unknown[], call: SessionHistoryCall) {
    if (!isSessionHistoryReadChannel(channel) || call.request.callerDocument !== call.document)
      throwIpcError('PERMISSION_DENIED', 'Task history caller changed');
    call.assertCurrent();
    const ctx = { ...call.request, signal: call.signal, assertCallerAuthorized: call.assertCurrent };
    callsByRequest.set(ctx, call);
    return runtime[channel](args, ctx);
  };
}
