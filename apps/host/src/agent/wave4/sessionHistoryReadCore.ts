import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { createHistoryReadRuntime, type HistoryReadExecutor, type HistoryReadRuntimePorts } from './historyReadRuntime.js';

export const SESSION_HISTORY_READ_CHANNELS = ['maker:get-session-tree', 'maker:rewind:preview'] as const;

export type SessionHistoryReadChannel = typeof SESSION_HISTORY_READ_CHANNELS[number];

export function isSessionHistoryReadChannel(name: string): name is SessionHistoryReadChannel {
  return (SESSION_HISTORY_READ_CHANNELS as readonly string[]).includes(name);
}

/** The original Host input queue executor, plus the row reader it restores tasks from. */
export interface SessionHistoryExecutor extends HistoryReadExecutor {
  readSession: HistoryReadRuntimePorts['readSession'];
}

export interface SessionHistoryReadPorts extends Omit<HistoryReadRuntimePorts, 'isDocumentCurrent' | 'executor' | 'readSession'> {
  executor(): SessionHistoryExecutor | null;
}

/** One request from an original native window, already admitted by the wave4 owner. */
export interface SessionHistoryCall {
  readonly request: HostIpcHandlerContext;
  readonly document: string;
  readonly signal: AbortSignal;
  assertCurrent(): void;
}

/**
 * Binds the guarded tree read and rewind preview to the account owner that admitted the request. One runtime serves
 * every window of that owner so its restore guard sees concurrent cold reads of the same task; each read still checks
 * its own window through the grant that admitted it, until that window navigates away or closes.
 */
export function createSessionHistoryReads(ports: SessionHistoryReadPorts) {
  const windows = new Map<string, SessionHistoryCall>();
  const runtime = createHistoryReadRuntime({
    ...ports,
    executor: () => ports.executor(),
    async readSession(id) {
      const executor = ports.executor();
      if (!executor) throwIpcError('UNSUPPORTED_CAPABILITY', 'Guarded local task history unavailable');
      return executor.readSession(id);
    },
    isDocumentCurrent(document) {
      const call = windows.get(document);
      if (!call) return false;
      try { call.assertCurrent(); return true; } catch { return false; }
    },
  });
  return function read(channel: SessionHistoryReadChannel, args: readonly unknown[], call: SessionHistoryCall) {
    if (!isSessionHistoryReadChannel(channel) || call.request.callerDocument !== call.document)
      throwIpcError('PERMISSION_DENIED', 'Task history caller changed');
    call.assertCurrent();
    const previous = windows.get(call.document);
    windows.set(call.document, call);
    if (previous !== call) call.signal.addEventListener('abort', () => {
      if (windows.get(call.document) === call) windows.delete(call.document);
    }, { once: true });
    return runtime[channel](args, { ...call.request, signal: call.signal, assertCallerAuthorized: call.assertCurrent });
  };
}
